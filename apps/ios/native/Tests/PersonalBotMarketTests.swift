import XCTest
import ZIPFoundation
@testable import LingxiCode

private final class BotPublicationURLProtocol: URLProtocol, @unchecked Sendable {
    static let lock = NSLock()
    static var requests: [URLRequest] = []
    static var responses: [(Int, Data)] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, data) = Self.lock.withLock {
            Self.requests.append(request)
            return Self.responses.isEmpty ? (500, Data()) : Self.responses.removeFirst()
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

final class PersonalBotMarketTests: XCTestCase {
    private var marketDraft: PersonalBotMarketDraft {
        .init(name: "手机 / Test Agent 🫧", summary: "Public demo", persona: "Test persona.\n第二行",
              license: "LicenseRef-Demo", licenseText: "Only for testing.")
    }

    private var draftWithExtras: PersonalBotMarketDraft {
        var draft = marketDraft
        draft.skills = [.init(name: " z-last ", text: "\u{feff}---\r\nname: z-last\r\n---\r\n  总结。\r\n"),
                        .init(name: "A.first", text: "  Review.  \n")]
        draft.resources = [" notes ", "FAQ_2"]
        draft.examples = [" Try it\n", "给我一个例子"]
        return draft
    }

    func testPersonalBotMarketPackageMatchesServiceFixtureAndRefusesPrivateText() throws {
        let release = try PersonalBotMarketPackage(marketDraft)
        XCTAssertEqual(release.bytes, try PersonalBotMarketPackage(marketDraft).bytes)
        // Fixture verified by local-app-market's validateBotPackage.
        XCTAssertEqual(release.digest, "368ab0488683240ed45b0c349cdc82f875dc333b03e9536825f515cfabde8e7c")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: release.manifest) as? [String: Any])
        XCTAssertEqual((object["files"] as? [[String: Any]])?.compactMap { $0["path"] as? String }, ["persona.md", "LICENSE"])
        XCTAssertEqual(object["skills"] as? [String], [])
        XCTAssertEqual(object["resources"] as? [String], [])
        XCTAssertNil(object["memory"])
        for secret in ["ownerUid: abc", "/Users/mine", "/home/admin", "/private/var/mobile/Documents",
                       "/data/user/0/app", "sk-" + String(repeating: "a", count: 24), "api_key=abc"] {
            var draft = marketDraft
            draft.persona = secret
            XCTAssertThrowsError(try PersonalBotMarketPackage(draft))
            draft = marketDraft
            draft.summary = secret
            XCTAssertThrowsError(try PersonalBotMarketPackage(draft))
        }
        var invalid = marketDraft
        invalid.version = "beta"
        XCTAssertThrowsError(try PersonalBotMarketPackage(invalid))
        invalid = marketDraft
        invalid.name = String(repeating: "🫧", count: 31)
        XCTAssertThrowsError(try PersonalBotMarketPackage(invalid))
        invalid = marketDraft
        invalid.licenseText = " \u{feff}\n"
        XCTAssertThrowsError(try PersonalBotMarketPackage(invalid))
    }

    func testBotExtrasPreserveSelectionOrderAndRoundTripThroughReviewAndInstall() async throws {
        let draft = draftWithExtras
        let package = try PersonalBotMarketPackage(draft)
        XCTAssertEqual(package.bytes, try PersonalBotMarketPackage(package.draft).bytes)
        // Independently computed by local-app-market's validateBotPackage.
        XCTAssertEqual(package.digest, "1d0b3f9e096b955704e7ea4dd934516ede9084897abd7e338e3900e8d52c3cd8")
        XCTAssertEqual(package.draft.skills.map(\.name), ["z-last", "A.first"])
        XCTAssertEqual(package.draft.resources, ["notes", "FAQ_2"])
        XCTAssertEqual(package.draft.examples, ["Try it", "给我一个例子"])
        let paths = ["skills/z-last/SKILL.md", "skills/A.first/SKILL.md"]
        let declared = ["persona.md", "LICENSE"] + paths
        let manifest = try XCTUnwrap(JSONSerialization.jsonObject(with: package.manifest) as? [String: Any])
        let decoded = try JSONDecoder().decode(BotMarketRelease.Manifest.self, from: package.manifest)
        XCTAssertEqual(decoded.files.map(\.path), declared)
        XCTAssertEqual(decoded.skills.map(\.path), paths)
        XCTAssertTrue(decoded.resources.allSatisfy { $0.required && $0.binding == "installer" })
        XCTAssertTrue(decoded.capabilities.allSatisfy { $0.operations == ["read"] })

        // Derive the registry's signed inventory from the actual ZIP, independently of the builder.
        let archive = try Archive(data: package.bytes, accessMode: .read)
        XCTAssertEqual(archive.map(\.path), (declared + ["lingxi-bot.json"]).sorted())
        let inventory = try archive.map { entry in
            var bytes = Data()
            _ = try archive.extract(entry) { bytes.append($0) }
            return PersonalBotMarketPackage.file(entry.path, bytes).merging(["executable": false]) { _, new in new }
        }
        let install = try verifyRelease(bytes: package.bytes, manifest: manifest, inventory: inventory, digest: package.digest)
        XCTAssertEqual(install.capabilities, ["chat.read_messages", "shared_resource.search"])
        XCTAssertEqual(install.info.resources, [.init(id: "notes", required: true), .init(id: "FAQ_2", required: true)])
        XCTAssertEqual(install.info.examples, package.draft.examples)
        XCTAssertEqual(install.info.skills.map(\.command), ["market:z-last", "market:A.first"])
        XCTAssertEqual(install.info, install.info.unbound)
        let stage = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: stage) }
        try install.materials.install(in: stage)
        for (path, skill) in zip(paths, draft.skills) {
            let preview = try await install.preview(path)
            XCTAssertEqual(Data(preview.utf8), Data(skill.text.utf8))
            XCTAssertEqual(try Data(contentsOf: stage.appendingPathComponent("market-package/" + path)), Data(skill.text.utf8))
        }

        var withoutResources = draft
        withoutResources.resources = []
        let smaller = try PersonalBotMarketPackage(withoutResources)
        let manifestWithoutResources = try JSONDecoder().decode(BotMarketRelease.Manifest.self, from: smaller.manifest)
        XCTAssertEqual(manifestWithoutResources.capabilities.map(\.tool), ["chat.read_messages"])
    }

    func testBotExtrasRejectUnsafeDirectoriesDuplicatesAndPrivateMaterial() {
        func rejects(_ code: String = "INVALID_BOT_EXTRAS", _ edit: (inout PersonalBotMarketDraft) -> Void,
                     line: UInt = #line) {
            var draft = draftWithExtras
            edit(&draft)
            XCTAssertThrowsError(try PersonalBotMarketPackage(draft), line: line) {
                XCTAssertEqual(($0 as? MarketFailure)?.code, code, line: line)
            }
        }
        for name in [" ", "..", "dir/name", "a..b", "trailing.", ".env", "x\\x", "x\0y", "中文", "MEMORY",
                     "chat", "runtime", "node_modules", "profile", "Aux.txt", "com1", "demo-token", "client.pem",
                     " Z-LAST ", String(repeating: "x", count: 65)] {
            rejects { $0.skills[1].name = name }
        }
        for body in ["", "\u{feff} \n", "zero\0byte"] { rejects { $0.skills[1].text = body } }
        for id in ["", "bad.id", "bad/id", "two words", "notes\n", String(repeating: "x", count: 129)] {
            rejects { $0.resources[1] = id }
        }
        for text in ["\t", "Try it ", "zero\0byte", String(repeating: "汉", count: 667)] {
            rejects { $0.examples[1] = text }
        }
        let token = "sk-" + String(repeating: "a", count: 24)
        rejects("SECRET_MATERIAL_FORBIDDEN") { $0.skills[0].name = token }
        rejects("SECRET_MATERIAL_FORBIDDEN") { $0.skills[0].name = "Users" }
        rejects("SECRET_MATERIAL_FORBIDDEN") { $0.skills[0].text = "password: private" }
        rejects("SECRET_MATERIAL_FORBIDDEN") { $0.skills[0].text = "请使用\(token)进行测试" }
        rejects("SECRET_MATERIAL_FORBIDDEN") { $0.examples[1] = "密钥AIza" + String(repeating: "x", count: 35) }
        rejects("SECRET_MATERIAL_FORBIDDEN") { $0.resources[1] = token }
        rejects("SECRET_MATERIAL_FORBIDDEN") { $0.examples[0] = "/home/me/notes" }
    }

    func testBotExtrasLimitCountsAndUTF8Bytes() throws {
        var draft = marketDraft
        draft.skills = (0..<100).map { .init(name: "demo\($0)", text: "Skill") }
        draft.skills[0] = .init(name: String(repeating: "S", count: 64), text: String(repeating: "a", count: 1_048_576))
        draft.resources = (0..<100).map { "id_\($0)" }
        draft.resources[0] = String(repeating: "R", count: 128)
        draft.examples = (0..<20).map { "example \($0)" }
        draft.examples[0] = String(repeating: "汉", count: 666) + "ab"
        XCTAssertNoThrow(try PersonalBotMarketPackage(draft))
        let valid = draft
        func invalid(_ edit: (inout PersonalBotMarketDraft) -> Void) {
            var copy = valid
            edit(&copy)
            XCTAssertThrowsError(try PersonalBotMarketPackage(copy)) {
                XCTAssertEqual(($0 as? MarketFailure)?.code, "INVALID_BOT_EXTRAS")
            }
        }
        invalid { $0.skills.append(.init(name: "extra", text: "Skill")) }
        invalid { $0.resources.append("extra") }
        invalid { $0.examples.append("extra") }
        invalid { $0.skills[0].text.append("a") }
        let large = draft.skills[0].text
        invalid { $0.skills = (0..<25).map { .init(name: "large\($0)", text: large) } }
    }

    func testBotMarketRequiresUploadProofAndIngestedReleaseDigest() throws {
        let package = try PersonalBotMarketPackage(draftWithExtras)
        var different = draftWithExtras
        different.skills[1].text = "  Rewind.  \n"
        let other = try PersonalBotMarketPackage(different)
        XCTAssertEqual(package.bytes.count, other.bytes.count)
        XCTAssertNotEqual(package.digest, other.digest)
        var version: [String: Any] = ["id": "v", "appId": "a", "schema": 3, "resourceKind": "bot",
                                       "expectedBytes": package.bytes.count, "status": "uploaded"]
        func validate() throws {
            let bytes = try JSONSerialization.data(withJSONObject: version)
            try JSONDecoder().decode(PersonalBotMarketVersion.self, from: bytes)
                .validate(listing: "a", version: "v", package: package)
        }
        func validateReceipt() throws {
            let bytes = try JSONSerialization.data(withJSONObject: ["data": version])
            try PersonalBotMarketVersion.verifyUpload(bytes, version: "v", package: package)
        }
        XCTAssertThrowsError(try validate())
        XCTAssertThrowsError(try validateReceipt())
        version["sha256"] = package.sha256
        XCTAssertThrowsError(try validate())
        version["sizeBytes"] = package.bytes.count + 1
        XCTAssertThrowsError(try validate())
        XCTAssertThrowsError(try validateReceipt())
        version["sizeBytes"] = package.bytes.count
        XCTAssertNoThrow(try validate())
        XCTAssertNoThrow(try validateReceipt())
        version["sha256"] = other.sha256
        XCTAssertThrowsError(try validateReceipt())
        version["sha256"] = package.sha256
        version["status"] = "pending_review"
        XCTAssertThrowsError(try validate())
        version["releaseDigest"] = other.digest
        XCTAssertThrowsError(try validate())
        version["releaseDigest"] = package.digest
        XCTAssertNoThrow(try validate())
        version["status"] = "published"
        version["sha256"] = NSNull()
        XCTAssertThrowsError(try validate())
    }

    @MainActor
    func testListingUpdatesRequireTheReviewedRevisionAndKeepIndependentDescription() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BotPublicationURLProtocol.self]
        let api = try MarketAPI(baseURL: URL(string: "https://market.test/api/v3/")!, configuration: config,
                                followsRedirects: false)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let receipts = try await LocalAppPublicationReceipts.open(directory: dir)
        let publisher = PersonalBotMarketPublisher(api: api, receipts: receipts, owner: "owner", botID: "bot")
        let scope = UnifiedAppMarket.digest(Data("\(api.baseURL.absoluteString)\0owner\0bot".utf8))
        let package = try PersonalBotMarketPackage(marketDraft)
        try await receipts.set(scope + ":listing", "listing")
        try await receipts.set(scope + ":" + package.digest + ":initial:version", "v1")

        func listing(_ revision: Int, _ summary: String) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["data": [
                "id": "listing", "resourceKind": "bot", "name": marketDraft.name, "revision": revision,
                "summary": summary, "description": "Keep this description", "permissions": ["canEdit": true]
            ]])
        }
        let version = try JSONSerialization.data(withJSONObject: ["data": [
            "id": "v1", "appId": "listing", "schema": 3, "resourceKind": "bot", "status": "published",
            "expectedBytes": package.bytes.count, "sizeBytes": package.bytes.count, "sha256": package.sha256,
            "releaseDigest": package.digest
        ]])
        let original = try listing(7, "Old summary")
        let edited = try listing(8, "Another edit")
        let updated = try listing(8, marketDraft.summary)
        let responses: [(Int, Data)] = [
            (200, original), (200, edited), (200, original), (412, Data()), (200, original),
            (200, updated), (200, version), (200, updated), (200, version)
        ]
        BotPublicationURLProtocol.lock.withLock {
            BotPublicationURLProtocol.responses = responses
            BotPublicationURLProtocol.requests = []
        }
        let change: PersonalBotListingChange
        do {
            _ = try await publisher.submit(package) { "token" }
            return XCTFail("Changing a live listing needs separate approval")
        } catch let required as PersonalBotListingChange { change = required }
        XCTAssertEqual(change.patch, ["summary": .string(marketDraft.summary)])
        XCTAssertEqual(change.summary, "Old summary")
        let rename = PersonalBotListingChange(listing: "listing", revision: 7, name: "Old name",
            summary: marketDraft.summary, newName: marketDraft.name, newSummary: marketDraft.summary)
        XCTAssertEqual(rename.patch, ["name": .string(marketDraft.name)])
        for code in ["REVISION_CONFLICT", "HTTP_412"] {
            do {
                _ = try await publisher.submit(package, approved: change) { "token" }
                XCTFail("Reject a concurrent update before touching the version")
            } catch { XCTAssertEqual((error as? MarketFailure)?.code, code) }
        }
        let result = try await publisher.submit(package, approved: change) { "token" }
        XCTAssertEqual(result.id, "v1")
        let retry = try await publisher.submit(package) { "token" }
        XCTAssertEqual(retry.id, "v1")
        let requests = BotPublicationURLProtocol.lock.withLock { BotPublicationURLProtocol.requests }
        XCTAssertEqual(requests.map(\.httpMethod), ["GET", "GET", "GET", "PATCH", "GET", "PATCH", "GET", "GET", "GET"])
        let patches = requests.filter { $0.httpMethod == "PATCH" }
        XCTAssertTrue(patches.allSatisfy { $0.value(forHTTPHeaderField: "If-Match") == "\"app-listing-r7\"" &&
            $0.url?.path == "/api/v3/bots/listing" && $0.value(forHTTPHeaderField: "Authorization") == "Bearer token" })
        XCTAssertEqual(Set(patches.compactMap { $0.value(forHTTPHeaderField: "Idempotency-Key") }).count, 1)
    }

    @MainActor
    func testMarketPublicationRetriesOnlyUnconfirmedStepsAndPinsUploadRoute() async throws {
        let package = try PersonalBotMarketPackage(draftWithExtras)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BotPublicationURLProtocol.self]
        let api = try MarketAPI(baseURL: URL(string: "https://market.test/api/v3/")!, configuration: config,
                                followsRedirects: false)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let receipts = try await LocalAppPublicationReceipts.open(directory: dir)
        let publisher = PersonalBotMarketPublisher(api: api, receipts: receipts, owner: "owner", botID: "bot")
        func envelope(_ data: [String: Any]) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["data": data])
        }
        func version(_ status: String, upload: String? = nil) throws -> Data {
            var response: [String: Any] = ["id": "v1", "appId": "listing", "schema": 3, "resourceKind": "bot",
                                           "expectedBytes": package.bytes.count, "status": status]
            if status != "awaiting_upload" {
                response["sha256"] = package.sha256
                response["sizeBytes"] = package.bytes.count
            }
            if let upload {
                response["upload"] = ["method": "PUT", "path": upload, "contentType": "application/octet-stream"]
            }
            return try envelope(response)
        }
        let listing = try envelope(["id": "listing", "resourceKind": "bot", "name": marketDraft.name,
                                    "summary": marketDraft.summary, "revision": 1, "permissions": ["canEdit": true]])
        let responses = try [(201, listing), (201, version("awaiting_upload", upload: "/api/v3/versions/v1/artifact")),
                             (200, version("uploaded")), (503, Data()), (200, listing), (200, version("uploaded")), (202, version("queued")),
                             (201, listing), (201, version("awaiting_upload", upload: "https://evil.test/file"))]
        BotPublicationURLProtocol.lock.withLock {
            BotPublicationURLProtocol.responses = responses
            BotPublicationURLProtocol.requests = []
        }
        do {
            _ = try await publisher.submit(package) { "token" }
            XCTFail("A lost publish response must be retryable")
        } catch { XCTAssertEqual((error as? MarketFailure)?.code, "HTTP_503") }
        let receipt = try await publisher.submit(package) { "token" }
        XCTAssertEqual(receipt.status, "queued")
        let other = PersonalBotMarketPublisher(api: api, receipts: receipts, owner: "other", botID: "bot")
        do {
            _ = try await other.submit(package) { "token" }
            XCTFail("Reject a mismatched artifact path before uploading")
        } catch { XCTAssertEqual((error as? MarketFailure)?.code, "INVALID_UPLOAD_URL") }
        let requests = BotPublicationURLProtocol.lock.withLock { BotPublicationURLProtocol.requests }
        XCTAssertEqual(requests.map { $0.url!.path }, [
            "/api/v3/bots", "/api/v3/bots/listing/versions", "/api/v3/versions/v1/artifact",
            "/api/v3/versions/v1/publish", "/api/v3/bots/listing", "/api/v3/versions/v1", "/api/v3/versions/v1/publish",
            "/api/v3/bots", "/api/v3/bots/listing/versions"
        ])
        XCTAssertTrue(requests.allSatisfy { $0.url?.host == "market.test" && $0.value(forHTTPHeaderField: "Authorization") == "Bearer token" })
        let keys = requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") }
        guard keys.count == 9 else { return XCTFail("Unexpected number of requests") }
        XCTAssertNotNil(keys[2])
        XCTAssertEqual(keys[3], keys[6])
        XCTAssertNotEqual(keys[0], keys[7])
    }
}

extension PersonalBotMarketTests {
    private func reviewedPackage(
        skill: String = "\u{feff}---\r\nname: demo\r\n---\r\nSummarize.",
        binding: [String: Any] = ["id": "notes", "binding": "installer", "required": true],
        skillMode: UInt16 = 0o644, extraFile: Bool = false,
        skillNames: [String] = ["demo"], compressed: Bool = false,
        editManifest: (inout [String: Any]) -> Void = { _ in },
        editArchive: (inout [String: Data]) -> Void = { _ in },
        modify: (inout [String: Any]) -> Void = { _ in }
    ) throws -> PersonalBotMarketInstall {
        let draft = marketDraft
        let package = try PersonalBotMarketPackage(draft)
        var manifest = try XCTUnwrap(JSONSerialization.jsonObject(with: package.manifest) as? [String: Any])
        let paths = skillNames.map { "skills/\($0)/SKILL.md" }
        var files = ["persona.md": Data(draft.persona.utf8), "LICENSE": Data(draft.licenseText.utf8),
                     "notes.txt": Data("For review only".utf8)]
        for path in paths { files[path] = Data(skill.utf8) }
        manifest["files"] = files.keys.sorted().map { PersonalBotMarketPackage.file($0, files[$0]!) }
        manifest["resources"] = [binding]
        manifest["examples"] = ["Try it"]
        manifest["skills"] = paths.map { ["path": $0] }
        editManifest(&manifest)
        files["lingxi-bot.json"] = try PersonalBotMarketPackage.canonical(manifest)
        let inventory = files.keys.sorted().map {
            PersonalBotMarketPackage.file($0, files[$0]!).merging(["executable": false]) { _, new in new }
        }
        if extraFile { files["unlisted.txt"] = Data("Unlisted".utf8) }
        editArchive(&files)
        let archive = try Archive(accessMode: .create)
        for (key, bytes) in files {
            try archive.addEntry(with: key, type: .file, uncompressedSize: Int64(bytes.count),
                                 permissions: key.hasPrefix("skills/") ? skillMode : 0o644,
                                 compressionMethod: compressed ? .deflate : .none) { offset, count in
                bytes.subdata(in: Int(offset)..<min(Int(offset) + count, bytes.count))
            }
        }
        let bytes = try XCTUnwrap(archive.data)
        let hash = UnifiedAppMarket.digest(bytes)
        let digest = try PersonalBotMarketPackage.releaseDigest(archiveHash: hash, manifest: manifest, files: inventory)
        return try verifyRelease(bytes: bytes, manifest: manifest, inventory: inventory, digest: digest, modify: modify)
    }

    private func verifyRelease(bytes: Data, manifest: [String: Any], inventory: [[String: Any]], digest: String,
                               modify: (inout [String: Any]) -> Void = { _ in }) throws -> PersonalBotMarketInstall {
        var release: [String: Any] = [
            "id": "v", "appId": "a", "resourceKind": "bot", "schema": 3, "publishedAt": "2026-11-01T12:00:00Z",
            "manifest": manifest, "dependencies": [], "files": inventory, "sha256": UnifiedAppMarket.digest(bytes),
            "releaseDigest": digest,
            "downloadPath": "/api/v3/bots/a/versions/v/download", "sizeBytes": bytes.count, "format": "zip"
        ]
        modify(&release)
        let data = try JSONSerialization.data(withJSONObject: release)
        return try JSONDecoder().decode(BotMarketRelease.self, from: data)
            .verified(listing: "a", version: "v", summary: marketDraft.summary,
                      authorization: .init(owner: "account", isCurrent: { true }), archive: bytes)
    }

    func testBotMarketIncludesReadOnlySkillsAndExamplesWithoutGrantingResourceAccess() throws {
        let text = "\u{feff}---\r\nname: demo\r\n---\r\nSummarize."
        let install = try reviewedPackage(skill: text)
        XCTAssertEqual(install.info.skills.map(\.command), ["market:demo"])
        let stage = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: stage) }
        try install.materials.install(in: stage)
        let package = stage.appendingPathComponent("market-package")
        XCTAssertEqual(try Data(contentsOf: package.appendingPathComponent("skills/demo/SKILL.md")), Data(text.utf8))
        XCTAssertEqual(try Data(contentsOf: package.appendingPathComponent("LICENSE")), Data(marketDraft.licenseText.utf8))
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: package.path)), ["LICENSE", "skills"])
        XCTAssertEqual(install.info.resources, [.init(id: "notes", required: true)])
        XCTAssertEqual(install.info.examples, ["Try it"])
        XCTAssertEqual(install.profile.skillNames, [])
        XCTAssertEqual(install.profile.persona, marketDraft.persona)
        XCTAssertEqual(install.profile.market, install.info)
        XCTAssertEqual(install.profile.permissionMode, "default")
        XCTAssertEqual(install.profile.memory, "")
    }

    func testCompressedReviewPreviewsOnDemandAndInstallsEveryApprovedSkill() async throws {
        let names = (0..<10).map { "demo\($0)" }
        let skill = String(repeating: "Summarize.\n", count: 3000)
        let install = try reviewedPackage(skill: skill, skillNames: names, compressed: true)
        XCTAssertEqual(install.info.skills.map(\.name), names)
        XCTAssertLessThan(install.archive.bytes.count, skill.utf8.count)
        async let first = install.preview("skills/demo0/SKILL.md")
        async let last = install.preview("skills/demo9/SKILL.md")
        let texts = try await [first, last]
        XCTAssertEqual(texts, [skill, skill])
        let note = try await install.preview("notes.txt")
        XCTAssertEqual(note, "For review only")
        do {
            _ = try await install.preview("skills/DEMO0/SKILL.md")
            XCTFail("Incorrect path accepted")
        } catch let failure as MarketFailure { XCTAssertEqual(failure.code, "INVALID_ENTRY") }

        let stage = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: stage) }
        try install.materials.install(in: stage)
        for name in names {
            let url = stage.appendingPathComponent("market-package/skills/\(name)/SKILL.md")
            XCTAssertEqual(try Data(contentsOf: url), Data(skill.utf8))
        }
    }

    func testPreviewCancellationDoesNotRevokeReviewButRevocationBlocksPreviewAndInstall() async throws {
        let install = try reviewedPackage()
        let canceled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await install.preview("LICENSE")
        }
        do {
            _ = try await canceled.value
            XCTFail("Cancelled preview completed")
        } catch is CancellationError {}
        let license = try await install.preview("LICENSE")
        XCTAssertEqual(license, marketDraft.licenseText)
        install.authorization.revoke()
        do {
            _ = try await install.preview("LICENSE")
            XCTFail("Revoked preview completed")
        } catch is PersonalBotMarketAuthorization.Revoked {}
        let stage = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        XCTAssertThrowsError(try install.materials.install(in: stage)) {
            XCTAssertTrue($0 is PersonalBotMarketAuthorization.Revoked)
        }
    }

    func testSignedManifestRejectsDuplicateOrMissingAssetsAndTooManySkillsBeforeLookup() {
        XCTAssertThrowsError(try reviewedPackage(editManifest: { manifest in
            var files = manifest["files"] as! [[String: Any]]
            files[0] = files[1]
            manifest["files"] = files
        }))
        XCTAssertThrowsError(try reviewedPackage(editManifest: { $0["skills"] = [["path": "skills/DEMO/SKILL.md"]] }))
        XCTAssertThrowsError(try reviewedPackage(skillNames: (0...100).map { "skill\($0)" })) {
            XCTAssertEqual(($0 as? MarketFailure)?.code, "INVALID_BOT_INVENTORY")
        }
        // Re-sign the archive with a changed, non-installable asset but keep the expected SHA.
        XCTAssertThrowsError(try reviewedPackage(editArchive: { $0["notes.txt"] = Data("For review ONLY".utf8) })) {
            XCTAssertEqual(($0 as? MarketFailure)?.code, "INVALID_BOT_FILE")
        }
    }

    func testBotMarketRejectsChangedOrUnsafeReleases() throws {
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["downloadPath"] = "https://example.invalid/steal" }))
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["id"] = "other" }))
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["format"] = "other" }))
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["dependencies"] = ["custom"] }))
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["publishedAt"] = NSNull() }))
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["releaseDigest"] = String(repeating: "0", count: 64) }))
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["sha256"] = String(repeating: "0", count: 64) }))
        XCTAssertThrowsError(try reviewedPackage(modify: { $0["sizeBytes"] = 1 }))
        XCTAssertThrowsError(try reviewedPackage(binding: ["id": "n", "binding": "installer", "required": true, "text": "bind me"]))
        XCTAssertThrowsError(try reviewedPackage(binding: ["id": "n", "binding": "automatic", "required": true]))
        XCTAssertThrowsError(try reviewedPackage(skill: "ownerUid: secret"))
        XCTAssertThrowsError(try reviewedPackage(skill: " \r\n\t "))
        XCTAssertThrowsError(try reviewedPackage(skillMode: 0o755))
        XCTAssertThrowsError(try reviewedPackage(extraFile: true))
    }

    @MainActor
    func testMarketArchiveDownloadsOnlyPinnedBytesWithAuthentication() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BotPublicationURLProtocol.self]
        let api = try MarketAPI(baseURL: URL(string: "https://market.test/api/v3/")!, configuration: config, followsRedirects: false)
        let fixture = Data("test".utf8)
        BotPublicationURLProtocol.lock.withLock {
            BotPublicationURLProtocol.requests = []
            BotPublicationURLProtocol.responses = Array(repeating: (200, fixture), count: 3)
        }
        let body = try await api.botArchive(listing: "a", version: "v", size: fixture.count, bearer: "token")
        XCTAssertEqual(body, fixture)
        let request = try XCTUnwrap(BotPublicationURLProtocol.lock.withLock { BotPublicationURLProtocol.requests.first })
        XCTAssertEqual(request.url?.absoluteString, "https://market.test/api/v3/bots/a/versions/v/download")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer token")
        for size in [fixture.count - 1, fixture.count + 1] {
            do {
                _ = try await api.botArchive(listing: "a", version: "v", size: size, bearer: "token")
                XCTFail("Mismatched archive size")
            } catch let error as MarketFailure { XCTAssertEqual(error.code, "INVALID_BOT_SIZE") }
        }
    }
}

extension PersonalBotMarketTests {
    @MainActor
    func testMarketLinksFromEverySectionRouteToLocalReviewWithoutSaving() throws {
        let install = try reviewedPackage()
        for origin in AppTab.allCases {
            let navigation = AppNavigationModel()
            navigation.tabs.select(origin)
            navigation.openMarketBot("listing", versionID: "release", intentID: nil)
            XCTAssertNotNil(navigation.tabs.selected.mode)
            XCTAssertNil(navigation.tabs.marketBotInstall)
            navigation.tabs.reviewMarketBot(install)
            XCTAssertEqual(navigation.tabs.selected, .bots)
            XCTAssertEqual(navigation.tabs.marketBotInstall, install)
            XCTAssertNil(navigation.tabs.personalBotProposal)
            XCTAssertNil(navigation.tabs.botsRequest)
        }
    }
}
