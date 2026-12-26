import XCTest
import ZIPFoundation
@testable import LingxiCode

final class LocalAppMarketTests: XCTestCase {
    func testServiceEnvelopePreservesNullSuccessAndFailure() throws {
        let decoder = JSONDecoder()
        let success = try decoder.decode(LocalAppServiceEnvelope<LocalAppJSON>.self,
            from: Data(#"{"ok":true,"value":null}"#.utf8))
        XCTAssertEqual(try success.result(), .null)
        let missing = try decoder.decode(LocalAppServiceEnvelope<LocalAppJSON>.self,
            from: Data(#"{"ok":true}"#.utf8))
        XCTAssertThrowsError(try missing.result()) { error in
            XCTAssertEqual((error as? LocalAppServiceFailure)?.code, "INVALID_RESPONSE")
        }
        let failure = try decoder.decode(LocalAppServiceEnvelope<UnifiedAppRecord>.self,
            from: Data(#"{"ok":false,"value":null,"error":{"code":"DENIED","message":"Denied"}}"#.utf8))
        XCTAssertThrowsError(try failure.result()) { error in
            XCTAssertEqual((error as? LocalAppServiceFailure)?.code, "DENIED")
        }
    }

    private var manifest: String { #"{"schema":2,"name":"Fixture","summary":"Fixture","entry":{"type":"static","path":"index.html"},"targets":[{"platform":"ios","environment":"web"}],"package":{"files":["lingxi-app.json","index.html"],"dependencyLocks":[]}}"# }
    func testExternalBrowserOriginAndExactReadinessMarker() throws {
        let origin = "http://127.0.0.1:33001"
        let url = URL(string: origin + "/__run/test/index.html?photo=kept")!
        XCTAssertTrue(LocalAppExternalBrowserURL.matches(url, origin: origin))
        let runID = "run + exact/&unicode-灵犀"
        let appRun = UnifiedAppRun(
            appId: "app-a",
            runId: "test",
            revision: 7,
            releaseDigest: "digest",
            phase: "running",
            services: [],
            error: nil,
            startedAtMs: 1,
            updatedAtMs: 1
        )
        let launch = LocalAppLaunch(run: appRun, url: url, origin: origin)
        let ready = try LocalAppAgentWakeURL.ready(launch, agentRunID: runID)
        let query = URLComponents(url: ready, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(query?.first(where: { $0.name == "photo" })?.value, "kept")
        XCTAssertEqual(query?.first(where: { $0.name == "__lingxi_ready" })?.value, runID)
        for value in ["http://127.0.0.1:33002/", "http://localhost:33001/", "https://127.0.0.1:33001/", "http://user@127.0.0.1:33001/"] {
            XCTAssertFalse(LocalAppExternalBrowserURL.matches(URL(string: value)!, origin: origin))
        }
        XCTAssertThrowsError(try LocalAppAgentWakeURL.ready(launch, agentRunID: "bad\nrun"))
        let staleLaunch = LocalAppLaunch(
            run: appRun,
            url: URL(string: origin + "/__run/old-run/index.html")!,
            origin: origin
        )
        XCTAssertThrowsError(try LocalAppAgentWakeURL.ready(staleLaunch, agentRunID: runID)) { error in
            XCTAssertEqual((error as? LocalAppServiceFailure)?.code, "STALE_APP_RUN_URL")
        }
    }
    @MainActor
    func testAgentHostRuntimeGateMatchesTheSelectedStoreOrFullTarget() {
        let hasMobileLinuxTarget = UnifiedAppMarket.targets.contains { $0.environment == "mobile-linux" }
        XCTAssertEqual(LocalAppAgentModelHost.usesMobileLinuxRuntime, hasMobileLinuxTarget)
    }
    func testMobileAuthoringReferenceAndTaskWireShape() throws {
        let configDirectory = MobileUserStorage.directories().configDirName
        let authoring = LocalAppAuthoring(
            sourceDirectory: "/home/user/\(configDirectory)/.apps/app-source",
            workspaceId: "12345678-1234-4abc-8def-1234567890ab",
            projectRef: .mobileProject("12345678-1234-4abc-8def-1234567890ab"),
            authoringSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            appId: "a12345678901234567890123456789012"
        )
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(authoring)) as? [String: Any])
        XCTAssertEqual(object["workspaceId"] as? String, "12345678-1234-4abc-8def-1234567890ab")
        let project = try XCTUnwrap(object["projectRef"] as? [String: Any])
        XCTAssertEqual(project["kind"] as? String, "mobileProject")
        XCTAssertEqual(project["projectId"] as? String, "12345678-1234-4abc-8def-1234567890ab")
        let incomplete = try JSONDecoder().decode(LocalAppAuthoring.self, from: Data(#"{"sourceDirectory":"/home/user/\#(configDirectory)/.apps/legacy"}"#.utf8))
        XCTAssertNil(incomplete.workspaceId)
        XCTAssertNil(incomplete.projectRef)

        let response = try JSONDecoder().decode(LocalAppAgentTaskListResponse.self, from: Data(#"{"appId":"a12345678901234567890123456789012","revision":7,"tasks":[{"runId":"run-1","requestId":"opaque request","state":"running","sequence":3,"createdAt":1000,"updatedAt":1200,"model":{"providerId":"p","modelId":"m"},"limits":{"maxTurns":20,"timeoutMs":600000},"progress":{"completedModelTurns":2,"turnLimit":20}}]}"#.utf8))
        XCTAssertEqual(response.revision, 7)
        XCTAssertEqual(response.tasks.first?.runId, "run-1")
        XCTAssertEqual(response.tasks.first?.requestId, "opaque request")
        XCTAssertNotEqual(response.tasks.first?.runId, response.tasks.first?.requestId)
        XCTAssertEqual(response.tasks.first?.progress?.completedModelTurns, 2)
        XCTAssertEqual(response.tasks.first?.limits.timeoutMs, 600_000)
    }
    func testNewAppAuthoringUsesTrustedPendingRegistrationWithCompleteMobileReference() throws {
        let sourceDirectory = MobileUserStorage.directories().appsGuestPath + "/notes-abcdef12"
        let authoring = LocalAppAuthoring(
            sourceDirectory: sourceDirectory,
            workspaceId: "12345678-1234-4abc-8def-1234567890ab",
            projectRef: .mobileProject("12345678-1234-4abc-8def-1234567890ab"),
            authoringSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        )

        let sourceID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        let requestID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        let request = try LocalAppAuthoringHostRequest.register(authoring, sourceID: sourceID, requestID: requestID, mode: .code, setCurrent: true)
        XCTAssertEqual(request["op"], .string("registerAuthoring"))
        XCTAssertEqual(request["sourceId"], .string(sourceID))
        XCTAssertEqual(request["requestId"], .string(requestID))
        XCTAssertEqual(request["sessionMode"], .string("code"))
        XCTAssertEqual(request["setCurrent"], .bool(true))
        let requestBytes = try JSONEncoder().encode(request)
        XCTAssertEqual(LocalAppAgentHostPolicy.requirement(for: String(decoding: requestBytes, as: UTF8.self)), .none)
        XCTAssertEqual(LocalAppAgentHostPolicy.requirement(for: #"{"op":"startNative"}"#), .currentConfiguration)
        XCTAssertEqual(LocalAppAgentHostPolicy.requirement(for: "invalid JSON"), .currentConfiguration)
        guard case .object(let fields)? = request["authoring"] else {
            return XCTFail("The trusted host request must carry the complete AuthoringRef.")
        }
        XCTAssertEqual(fields["workspaceId"], .string("12345678-1234-4abc-8def-1234567890ab"))
        XCTAssertEqual(fields["sourceDirectory"], .string(sourceDirectory))
        XCTAssertEqual(fields["authoringSessionId"], .string("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
        XCTAssertNil(fields["appId"], "Pending first-publish registration has no App ID yet.")
        guard case .object(let project)? = fields["projectRef"] else {
            return XCTFail("The AuthoringRef must identify the dedicated mobile Project.")
        }
        XCTAssertEqual(project["kind"], .string("mobileProject"))
        XCTAssertEqual(project["projectId"], .string("12345678-1234-4abc-8def-1234567890ab"))

        XCTAssertNoThrow(try LocalAppAuthoringHostRequest.register(LocalAppAuthoring(
            sourceDirectory: authoring.sourceDirectory,
            workspaceId: authoring.workspaceId,
            projectRef: authoring.projectRef,
            authoringSessionId: authoring.authoringSessionId,
            appId: "a12345678901234567890123456789012"
        ), sourceID: sourceID, requestID: requestID, mode: .code, setCurrent: false))
        XCTAssertThrowsError(try LocalAppAuthoringHostRequest.register(LocalAppAuthoring(
            sourceDirectory: authoring.sourceDirectory,
            workspaceId: authoring.workspaceId,
            projectRef: .mobileProject("different-project"),
            authoringSessionId: authoring.authoringSessionId
        ), sourceID: sourceID, requestID: requestID, mode: .code, setCurrent: false))
        XCTAssertThrowsError(try LocalAppAuthoringHostRequest.register(authoring, sourceID: "invalid", requestID: requestID, mode: .code, setCurrent: false))
        XCTAssertThrowsError(try LocalAppAuthoringHostRequest.register(authoring, sourceID: sourceID, requestID: "invalid", mode: .code, setCurrent: false))
        XCTAssertThrowsError(try LocalAppAuthoringHostRequest.register(authoring, sourceID: sourceID, requestID: requestID, mode: .chat, setCurrent: false))
    }

    func testExactAuthoringLookupBindsProjectSessionSourceAndApp() throws {
        let project = UUID().uuidString.lowercased()
        let session = UUID().uuidString.lowercased()
        let source = MobileUserStorage.directories().appsGuestPath + "/owner-test"
        let owner = LocalAppAuthoringOwner(sourceDirectory: source, projectID: project, sessionID: session, appID: nil)
        let binding = LocalAppAuthoring(sourceDirectory: source, workspaceId: project,
                                        projectRef: .mobileProject(project), authoringSessionId: session)
        XCTAssertTrue(owner.matches(binding))
        var wrong = binding
        wrong.workspaceId = UUID().uuidString
        XCTAssertFalse(owner.matches(wrong))
        wrong = binding; wrong.projectRef = .mobileProject(UUID().uuidString)
        XCTAssertFalse(owner.matches(wrong))
        wrong = binding; wrong.authoringSessionId = UUID().uuidString
        XCTAssertFalse(owner.matches(wrong))
        wrong = binding; wrong.sourceDirectory += "-other"
        XCTAssertFalse(owner.matches(wrong))
        wrong = binding; wrong.appId = "different-app"
        XCTAssertTrue(owner.matches(wrong), "Published metadata does not replace the immutable owner receipt")
        let request = try LocalAppAuthoringHostRequest.getGrant(sourceDirectory: source, projectID: project, sessionID: session, mode: .code)
        XCTAssertEqual(request["op"], .string("getAuthoringGrant"))
        XCTAssertEqual(request["sourceDirectory"], .string(source))
        XCTAssertEqual(request["projectId"], .string(project))
        XCTAssertEqual(request["authoringSessionId"], .string(session))
        XCTAssertEqual(request["sessionMode"], .string("code"))
        XCTAssertThrowsError(try LocalAppAuthoringHostRequest.getGrant(sourceDirectory: source, projectID: project, sessionID: "not-a-uuid", mode: .code))
        XCTAssertThrowsError(try LocalAppAuthoringHostRequest.getGrant(sourceDirectory: source, projectID: project, sessionID: session, mode: .chat))
    }

    func testMissingAuthoringSourceDoesNotRequireAReceipt() throws {
        let missing = try JSONDecoder().decode(LocalAppAuthoringResolution.self,
            from: Data(#"{"action":"sourceMissing","sourceDirectory":"","authoring":null,"authoringSessionId":null}"#.utf8))
        XCTAssertEqual(missing.action, "sourceMissing")
        XCTAssertNil(missing.sourceId)
        XCTAssertNil(missing.sourcePath)
    }

    func testAuthoringReceiptRequiresCodeModeFromNativeResponse() throws {
        let json = #"{"sourceDirectory":"/home/test/.apps/source","workspaceId":"11111111-1111-4111-8111-111111111111","projectRef":{"kind":"mobileProject","projectId":"11111111-1111-4111-8111-111111111111"},"authoringSessionId":"22222222-2222-4222-8222-222222222222","sessionMode":"code","sourceId":"33333333-3333-4333-8333-333333333333","ownerAppId":"app-id"}"#
        let receipt = try JSONDecoder().decode(LocalAppAuthoringReceipt.self, from: Data(json.utf8))
        XCTAssertEqual(receipt.sessionMode, .code)
        XCTAssertEqual(receipt.authoring.authoringSessionId, "22222222-2222-4222-8222-222222222222")
        XCTAssertTrue(receipt.matchesSourceID("33333333-3333-4333-8333-333333333333"))
        XCTAssertFalse(receipt.matchesSourceID("44444444-4444-4444-8444-444444444444"))
        XCTAssertEqual(receipt.ownerAppId, "app-id")
        XCTAssertThrowsError(try JSONDecoder().decode(LocalAppAuthoringReceipt.self,
            from: Data(json.replacingOccurrences(of: ",\"sessionMode\":\"code\"", with: "").utf8)))
        XCTAssertThrowsError(try JSONDecoder().decode(LocalAppAuthoringReceipt.self,
            from: Data(json.replacingOccurrences(of: ",\"sourceId\":\"33333333-3333-4333-8333-333333333333\"", with: "").utf8)))
    }

    @MainActor
    func testChatCannotEnterNativeAuthoringOrLocalPublication() async throws {
        let client = LocalAppServiceClient()
        let library = UnifiedLocalApps(client: client)
        do {
            _ = try await library.createAuthoring(name: "Notes", requestID: UUID().uuidString.lowercased(), mode: .chat)
            XCTFail("Chat must be rejected before the native create request")
        } catch let failure as LocalAppServiceFailure { XCTAssertEqual(failure.code, "requiresCode") }
        do {
            let _: LocalAppPublishResult = try await client.request(["op": .string("publish"), "sourcePath": .string("/missing")],
                                                                     purpose: .development(.chat))
            XCTFail("Chat must be rejected before publishing")
        } catch let failure as LocalAppServiceFailure { XCTAssertEqual(failure.code, "requiresCode") }
        do {
            _ = try await client.agentHost(#"{"op":"createAuthoring","name":"Notes"}"#, authoringMode: .chat)
            XCTFail("The raw native host ingress must reject Chat")
        } catch let failure as LocalAppServiceFailure { XCTAssertEqual(failure.code, "requiresCode") }
        XCTAssertNoThrow(try LocalAppDevelopmentAdmission.requireCode(.code))
    }

    @MainActor
    func testAuthoringRegistrationSerializesOneAppAndKeepsLatestSelection() async {
        let order = LocalAppAuthoringRegistrationOrder()
        let first = order.issue(key: "app:a")
        let firstLease = await order.acquire(key: first.key)
        let second = order.issue(key: "app:a")
        let other = order.issue(key: "app:b")
        let otherLease = await order.acquire(key: other.key)
        XCTAssertTrue(order.isCurrent(other), "Another app is not blocked by A's registration")
        order.release(otherLease)

        let started = expectation(description: "second registration waiting")
        var secondAcquired = false
        let waiting = Task { @MainActor in
            started.fulfill()
            let lease = await order.acquire(key: second.key)
            secondAcquired = true
            XCTAssertTrue(order.isCurrent(second))
            order.release(lease)
        }
        await fulfillment(of: [started], timeout: 1)
        XCTAssertFalse(secondAcquired)
        XCTAssertFalse(order.isCurrent(first), "A delayed first owner may add only its immutable receipt")
        order.release(firstLease)
        await waiting.value
        XCTAssertTrue(secondAcquired)
    }

    @MainActor
    func testDelayedAuthoringCannotReplaceNewerProjectSelection() throws {
        let order = LocalAppAuthoringRegistrationOrder()
        let older = order.issueNavigation()
        let newer = order.issueNavigation()
        let (authority, revision) = try XCTUnwrap(order.reserveProjectSelection(projectID: "project", sequence: newer))
        XCTAssertNil(order.reserveProjectSelection(projectID: "project", sequence: older))
        XCTAssertNoThrow(try authority.commit(revision: revision) { _ in })
        order.invalidateProjectSelection(projectID: "project")
        XCTAssertThrowsError(try authority.commit(revision: revision) { _ in })
        XCTAssertNotNil(order.reserveProjectSelection(projectID: "different-project", sequence: older))
    }
    @MainActor
    func testAuthoringDirectoryUsesLinuxHomeNotDefaultWorkspaceRoot() throws {
        let paths = MobileUserStorage.directories()
        let home = URL(fileURLWithPath: paths.home).resolvingSymlinksInPath()
        XCTAssertEqual(try UnifiedLocalApps.hostSourceDirectory(paths.appsGuestPath + "/test").path,
                       home.appendingPathComponent(String(paths.appsGuestPath.dropFirst(paths.guestHome.count + 1)) + "/test").path)
        XCTAssertThrowsError(try UnifiedLocalApps.hostSourceDirectory(paths.guestHome + "/../../outside"))
        XCTAssertThrowsError(try UnifiedLocalApps.hostSourceDirectory("/root/private"))
    }
    func testServiceErrorsRemainExplicit() throws {
        let bytes = Data(#"{"ok":false,"error":{"code":"executionConsentRequired","message":"Approve this digest"}}"#.utf8)
        let envelope = try JSONDecoder().decode(LocalAppServiceEnvelope<[UnifiedAppRecord]>.self,from:bytes)
        XCTAssertThrowsError(try envelope.result()) { XCTAssertEqual(($0 as? LocalAppServiceFailure)?.code,"executionConsentRequired") }
        let invalid = try JSONDecoder().decode(LocalAppServiceEnvelope<[UnifiedAppRecord]>.self,from:Data(#"{"ok":true}"#.utf8))
        XCTAssertThrowsError(try invalid.result())
    }
    func testStaticAndExecutableManifestDistinction() throws {
        let basic = try JSONDecoder().decode(UnifiedAppManifest.self,from:Data(manifest.utf8))
        XCTAssertFalse(basic.executesCode)
        var value = try JSONSerialization.jsonObject(with:Data(manifest.utf8)) as! [String:Any]
        value["install"] = [["command":"npm ci"]]
        XCTAssertTrue(try JSONDecoder().decode(UnifiedAppManifest.self,from:JSONSerialization.data(withJSONObject:value)).executesCode)
    }
    func testPackageRejectsTraversalAliasesAndMalformedZip() throws {
        for path in ["../index.html","/index.html","a/../b","a\\b","a//b","a/%2e",".hidden","a/last.","a/last ","C:a"] { XCTAssertThrowsError(try MarketPackageFiles.safePath(path),path) }
        XCTAssertEqual(try MarketPackageFiles.safePath("assets/main.js"),"assets/main.js")
        XCTAssertEqual(try MarketPackageFiles.safePath("e\u{301}.html"),"é.html")
        XCTAssertThrowsError(try MarketPackageFiles.validateZIP(Data()))
    }
    func testSourceArchiveRequiresManifestAndPreservesOldSource() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let source = root.appendingPathComponent("source"), extracted = root.appendingPathComponent("extracted")
        try FileManager.default.createDirectory(at:source,withIntermediateDirectories:true)
        try FileManager.default.createDirectory(at:extracted,withIntermediateDirectories:true)
        try Data(manifest.utf8).write(to:source.appendingPathComponent("lingxi-app.json"))
        try Data("<!doctype html><html>fixture</html>".utf8).write(to:source.appendingPathComponent("index.html"))
        let zip = root.appendingPathComponent("source.zip")
        try FileManager.default.zipItem(at:source,to:zip,shouldKeepParent:false)
        try MarketPackageFiles.extract(zip,to:extracted)
        let bytes = try Data(contentsOf: zip)
        let verified = root.appendingPathComponent("verified")
        try FileManager.default.removeItem(at: zip)
        try MarketPackageFiles.extract(bytes, to: verified)
        XCTAssertEqual(try Data(contentsOf: verified.appendingPathComponent("index.html")),
                       try Data(contentsOf: extracted.appendingPathComponent("index.html")))
        var malformed = bytes
        malformed[6] |= 1
        XCTAssertThrowsError(try MarketPackageFiles.extract(malformed, to: root.appendingPathComponent("malformed")))
        XCTAssertEqual(try Data(contentsOf:source.appendingPathComponent("index.html")),try Data(contentsOf:extracted.appendingPathComponent("index.html")))
        XCTAssertTrue(FileManager.default.fileExists(atPath:source.appendingPathComponent("lingxi-app.json").path))
    }
    func testPublicationIdentitySurvivesRecreationAndCorruptionStopsMutations() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = try await LocalAppPublicationReceipts.open(directory: directory)
        let recreated = try await LocalAppPublicationReceipts.open(directory: directory)
        async let originalKey = first.mutationKey("release:createVersion")
        async let concurrentKey = recreated.mutationKey("release:createVersion")
        let keys = try await (originalKey, concurrentKey)
        XCTAssertEqual(keys.0, keys.1)
        let original = try await first.fixedValue("listing:createBody", proposed: "original name")
        let replayed = try await recreated.fixedValue("listing:createBody", proposed: "renamed in another release")
        XCTAssertEqual(original, "original name")
        XCTAssertEqual(replayed, original)
        try await recreated.set("listing", "market-id")
        let listing = try await first.get("listing")
        XCTAssertEqual(listing, "market-id")
        try Data("invalid receipt".utf8).write(to: directory.appendingPathComponent("receipts.json"))
        do { _ = try await recreated.mutationKey("release:publish"); XCTFail("Corrupt receipt accepted") } catch {}
        XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent("receipts.json")), Data("invalid receipt".utf8))
    }

    func testUnsubmittedArchiveRecoveryAndSubmittedArchiveProtection() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let receipts = try await LocalAppPublicationReceipts.open(directory: directory)
        let archive = directory.appendingPathComponent("source.zip")
        try Data("orphan from failed receipt write".utf8).write(to: archive)
        let original = Data(repeating: 17, count: 25 * 1024 * 1024)
        let prepared = try await receipts.preparedArchive(archive, releaseKey: "release", proposed: original)
        let retry = try await receipts.preparedArchive(archive, releaseKey: "release", proposed: Data("different ZIP timestamp".utf8))
        XCTAssertEqual(prepared, original)
        XCTAssertEqual(retry, original)
        let digest = try await receipts.reviewedArchiveDigest(archive, releaseKey: "release", reviewed: original)
        XCTAssertEqual(digest, UnifiedAppMarket.digest(original))
        do {
            _ = try await receipts.reviewedArchiveDigest(archive, releaseKey: "release", reviewed: Data())
            XCTFail("Different review accepted")
        } catch {}
        _ = try await receipts.mutationKey("release:createVersion")
        try Data("changed".utf8).write(to: archive)
        do {
            _ = try await receipts.preparedArchive(archive, releaseKey: "release", proposed: original)
            XCTFail("Tampered archive accepted")
        } catch {}
        try FileManager.default.removeItem(at: archive)
        do {
            _ = try await receipts.preparedArchive(archive, releaseKey: "release", proposed: original)
            XCTFail("Missing archive recreated after submission")
        } catch {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: archive.path))
    }

    func testUnwritablePublicationReceiptDoesNotIssueAnIdentity() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let receipts = try await LocalAppPublicationReceipts.open(directory: directory)
        // Replacing the directory with a file models a failed local commit.
        try FileManager.default.removeItem(at: directory)
        try Data().write(to: directory)
        do { _ = try await receipts.mutationKey("release:publish"); XCTFail("Undurable key returned") } catch {}
    }
    func testDownloadPreservesBytesAndRejectsExtraOrMissingData() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LocalAppMarketProtocol.self]
        let url = try XCTUnwrap(URL(string: "https://fixture.test/file"))
        let api = try MarketAPI(baseURL: url, configuration: config)
        let destination = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: destination) }
        LocalAppMarketProtocol.response = String(repeating: "x", count: 1_048_576)
        let original = Data(LocalAppMarketProtocol.response.utf8)
        for count in [original.count, original.count + 1, original.count - 1] {
            let artifact = MarketDistribution.Artifact(format: "zip", filename: "test.zip", sizeBytes: count, sha256: "", downloadUrl: url)
            do {
                try await api.download(artifact, to: destination) { _ in }
                XCTAssertEqual(count, original.count)
                XCTAssertEqual(try Data(contentsOf: destination), original)
            } catch let error as MarketFailure {
                XCTAssertNotEqual(count, original.count)
                XCTAssertEqual(error.code, "SIZE_MISMATCH")
            }
        }
    }

    func testMarketQueriesOverlapAndResolveTiesInTargetOrder() async throws {
        actor Starts {
            var environments = Set<String>()
            func begin(_ environment: String) { environments.insert(environment) }
            func count() -> Int { environments.count }
        }
        let starts = Starts()
        let targets = ["web", "mobile-linux"].map { UnifiedAppManifest.Target(platform: "ios", environment: $0) }
        let template = #"{"schema":2,"appId":"a","versionId":"v1","sequence":1,"releaseDigest":"digest","manifest":\#(manifest),"files":[],"dependencies":[],"artifact":{"format":"zip","filename":"source.zip","sizeBytes":2,"sha256":"digest","downloadUrl":"https://fixture.test/source.zip"},"executionConsentRequired":false}"#
        let result = try await MarketAPI.selectDistribution(targets: targets) { target in
            await starts.begin(target.environment)
            if target.environment == "web" {
                for _ in 0..<100 {
                    if await starts.count() == 2 { break }
                    try await Task.sleep(for: .milliseconds(10))
                }
                guard await starts.count() == 2 else { throw MarketFailure("SERIAL_REQUESTS") }
            }
            let body = template.replacingOccurrences(of: "v1", with: target.environment)
            return try JSONDecoder().decode(MarketDistribution.self, from: Data(body.utf8))
        }
        XCTAssertEqual(result.versionId, "web")
        let fallback = try await MarketAPI.selectDistribution(targets: targets) { target in
            guard target.environment == "mobile-linux" else { throw MarketFailure("NO_COMPATIBLE_RELEASE") }
            return result
        }
        XCTAssertEqual(fallback.sequence, 1)
        do {
            _ = try await MarketAPI.selectDistribution(targets: targets) { _ in throw MarketFailure("DENIED") }
            XCTFail("must propagate errors")
        } catch let error as MarketFailure { XCTAssertEqual(error.code, "DENIED") }
    }

    func testDistributionSelectsPostTargetAndKeepsCatalogAnonymous() async throws {
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [LocalAppMarketProtocol.self]
        let api = try MarketAPI(baseURL:URL(string:"https://fixture.test/api/v2")!,configuration:config)
        LocalAppMarketProtocol.response = "{\"data\":{\"schema\":2,\"appId\":\"a\",\"versionId\":\"v1\",\"sequence\":1,\"releaseDigest\":\"digest\",\"manifest\":\(manifest),\"files\":[],\"dependencies\":[],\"artifact\":{\"format\":\"zip\",\"filename\":\"source.zip\",\"sizeBytes\":2,\"sha256\":\"digest\",\"downloadUrl\":\"https://fixture.test/source.zip\"},\"executionConsentRequired\":false}}"
        let result = try await api.distribution("a",target:.init(platform:"ios",environment:"web",architecture:"aarch64",channels:["full"],capabilities:[]))
        XCTAssertEqual(result.versionId,"v1")
        let request = try XCTUnwrap(LocalAppMarketProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod,"POST")
        XCTAssertEqual(request.url?.path,"/api/v2/apps/a/distribution")
        XCTAssertNil(request.value(forHTTPHeaderField:"Authorization"))
        XCTAssertThrowsError(try MarketAPI(baseURL:URL(string:"http://fixture.test/api/v2")!))
    }
    func testBrowserMarketURLIsScopedToIOS() throws {
        let api = try MarketAPI(baseURL: URL(string: "https://fixture.test/api/v2")!)
        XCTAssertEqual(api.browseURL?.absoluteString, "https://fixture.test/?platform=ios")
    }
    func testDistributionRefusesOtherPlatformsAndChannels() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LocalAppMarketProtocol.self]
        let api = try MarketAPI(baseURL: URL(string: "https://fixture.test/api/v2")!, configuration: config)
        let incompatible = ["android", "macos", "windows", "linux"].map {
            manifest.replacingOccurrences(of: "\"platform\":\"ios\"", with: "\"platform\":\"\($0)\"")
        } + [manifest.replacingOccurrences(of: "\"environment\":\"web\"", with: "\"environment\":\"web\",\"channels\":[\"other\"]")]
        for value in incompatible {
            LocalAppMarketProtocol.response = "{\"data\":{\"schema\":2,\"appId\":\"a\",\"versionId\":\"v1\",\"sequence\":1,\"releaseDigest\":\"digest\",\"manifest\":\(value),\"files\":[],\"dependencies\":[],\"artifact\":{\"format\":\"zip\",\"filename\":\"source.zip\",\"sizeBytes\":2,\"sha256\":\"digest\",\"downloadUrl\":\"https://fixture.test/source.zip\"},\"executionConsentRequired\":false}}"
            do {
                _ = try await api.distribution("a", target: .init(platform: "ios", environment: "web", channels: ["full"]))
                XCTFail("A release for another platform or channel must not be installed")
            } catch let error as MarketFailure { XCTAssertEqual(error.code, "NO_COMPATIBLE_RELEASE") }
        }
    }

}
private final class LocalAppMarketProtocol: URLProtocol, @unchecked Sendable {
    static var response = "{}"
    static var lastRequest: URLRequest?
    override class func canInit(with request:URLRequest) -> Bool { true }
    override class func canonicalRequest(for request:URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.lastRequest = request
        client?.urlProtocol(self,didReceive:HTTPURLResponse(url:request.url!,statusCode:200,httpVersion:nil,headerFields:["Content-Type":"application/json"])!,cacheStoragePolicy:.notAllowed)
        client?.urlProtocol(self,didLoad:Data(Self.response.utf8)); client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
