// EngineRoundtripTests.swift — M10 A2 / P4.
//
// Simulator XCTest e2e that proves the FULL in-process path the SwiftUI app
// rides:  Swift caller → UniFFI (`buildIosEngine` + `MobileEngineHandle.submit`)
// → in-process engine (its handle-owned tokio runtime) → adapter → the Swift
// `IosEventListener` callback.  This is the in-process analog of the verified
// Electron↔bridge real-conversation path: ONE protocol (`client-protocol`), ONE
// transport (UniFFI), ONE listener.
//
// It runs with an isolated configuration and no account credentials:
//
//   * `buildIosEngineWithConfig(...)` still succeeds — the engine host is constructed and
//     the foreign listener is registered (the "handshake").  Construction does
//     NOT touch the network and does NOT require a key.
//   * `submit(.sendPrompt(...))` returns Ok — per the binding contract, a turn
//     failure is NOT thrown from `submit`; the turn is spawned on the engine's
//     runtime and `submit` returns once it is queued.
//   * the keyless turn then fails at the model boundary and the adapter streams a
//     TERMINAL `.error` or `.turnEnded(stopReason: "model_error")` back.
//
// On the simulator `cfg(target_os = "ios")` is TRUE, so `buildIosEngine` builds
// the REAL `IosPlatform` whose `http` handle is the shared `reqwest` + `rustls`
// client (`platform_common::http::ReqwestHttp`).  Missing credentials may be
// rejected locally before any request is attempted; if a transport `.error`
// arrives, this test still verifies it is not the old posix-minimal SSE stub.
//
// So a keyless run is itself a complete proof: engine-build succeeded AND a real
// engine-originated event arrived through the UniFFI callback on the listener AND
// it reaches a terminal model-error outcome.  (WITH a key, the same path streams
// `.textDelta`; this test does not require or assert that, so it never needs a
// secret in CI.)
//
// No credentials are supplied, read from the environment or logged.

import XCTest

// The app target (`LingxiCode`) compiles the generated UniFFI bindings, so the
// public engine surface (`buildIosEngine`, `MobileEngineHandle`, `ClientCommand`,
// `ClientEvent`, `IosEventListener`) is visible here via the host app module.
@testable import LingxiCode

// The per-namespace FFI clang module is provided by LingxiCodeFFI.xcframework,
// which this test target also links — mirroring the app's `canImport` guard so
// the suite degrades to a skip if the engine bindings are not present.
#if canImport(harness_runtimeFFI)
    import harness_runtimeFFI
#endif

#if canImport(harness_runtimeFFI)

    /// A test `IosEventListener` that records every inbound `ClientEvent` and
    /// fulfils an expectation when a terminal event (`error` or `turnEnded`)
    /// arrives.  Thread-safe: Rust delivers `onEvent` from the engine runtime.
    final class CollectingListener: IosEventListener, @unchecked Sendable {
        private let lock = NSLock()
        private var _events: [ClientEvent] = []
        /// Fulfilled the first time a terminal event is observed.
        let terminal: XCTestExpectation?

        init(terminal: XCTestExpectation? = nil) {
            self.terminal = terminal
        }

        /// Snapshot of everything received so far (copy under lock).
        var events: [ClientEvent] {
            lock.lock(); defer { lock.unlock() }
            return _events
        }

        /// Transfer the current batch to a single consumer. Later arrivals stay queued.
        func drainEvents() -> [ClientEvent] {
            lock.withLock {
                defer { _events = [] }
                return _events
            }
        }

        func onEvent(event: ClientEvent) async {
            lock.lock()
            _events.append(event)
            let isTerminal: Bool
            switch event {
            case .error, .turnEnded:
                isTerminal = true
            default:
                isTerminal = false
            }
            lock.unlock()
            if isTerminal {
                // Fulfil exactly once; XCTestExpectation tolerates extra fulfils
                // only when assertForOverFulfill is off, so guard with a flag.
                terminal?.fulfill()
            }
        }

        func onWorkflowProgress(
            originSessionId _: String,
            taskId _: String,
            runId _: String,
            progress _: WorkflowProgressDto
        ) async {}

    }

    /// A no-op `IosPermissionSink` for the keyless round-trip: the keyless turn
    /// fails before any tool runs, so no permission is ever requested. Required
    /// only to satisfy `buildIosEngineWithConfig`'s `permissions:` parameter.
    final class NoopPermissionSink: IosPermissionSink, @unchecked Sendable {
        func onRequest(request: PermissionRequest) async {}
    }

    final class NoopEventListener: IosEventListener, @unchecked Sendable {
        func onEvent(event: ClientEvent) async {}
        func onWorkflowProgress(
            originSessionId _: String,
            taskId _: String,
            runId _: String,
            progress _: WorkflowProgressDto
        ) async {}
    }

    /// A test listener that fulfils a distinct expectation for each model event
    /// kind (SHIP-BLOCKER #2). Used to prove the OUT-OF-BAND model-state path:
    /// `ListModels`→`ModelList` and `SetModel`→`ModelChanged` flow over the same
    /// UniFFI listener WITHOUT a text turn. Thread-safe (Rust delivers off-runtime).
    final class ModelListener: IosEventListener, @unchecked Sendable {
        private let lock = NSLock()
        private(set) var modelList: (models: [String], current: String)?
        private(set) var changedModel: String?
        private var nextList: XCTestExpectation?
        let gotList: XCTestExpectation
        let gotChanged: XCTestExpectation

        init(gotList: XCTestExpectation, gotChanged: XCTestExpectation) {
            self.gotList = gotList
            self.gotChanged = gotChanged
            gotList.assertForOverFulfill = false
            gotChanged.assertForOverFulfill = false
        }

        func expectNextList(_ expectation: XCTestExpectation) {
            lock.lock(); nextList = expectation; lock.unlock()
        }

        func onEvent(event: ClientEvent) async {
            switch event {
            case let .modelList(models, current, _, _):
                lock.lock(); modelList = (models, current); let next = nextList; nextList = nil; lock.unlock()
                gotList.fulfill()
                next?.fulfill()
            case let .modelChanged(model, _):
                lock.lock(); changedModel = model; lock.unlock()
                gotChanged.fulfill()
            default:
                break
            }
        }


        func onWorkflowProgress(
            originSessionId _: String,
            taskId _: String,
            runId _: String,
            progress _: WorkflowProgressDto
        ) async {}

    }

    final class EngineRoundtripTests: XCTestCase {

        @MainActor
        func testOfficialDeepSeekSnapshotBuildsEngineWithoutDuplicateProfile() async throws {
            let fixture = try MobileWorkspaceNativeTestFixture(testCase: self)
            let sandbox = fixture.sandboxRoot

            let repository = ProviderRepository(
                persistenceURL: fixture.caseDirectory.appendingPathComponent("provider-settings.json")
            )
            let deepSeek = repository.addProfile(presetID: "deepseek")
            repository.setDefaultProfile(deepSeek)
            let snapshot = repository.makeLaunchSnapshot()
            let directories = MobileUserStorage.directories(
                managedRoot: sandbox.appendingPathComponent("runtime", isDirectory: true).path
            )

            let config = IosEngineLaunchConfigFfi(
                appVersion: nil,
                appAgentHost: false,
                brandId: directories.brandId,
                linuxUser: directories.linuxUser,
                configDirName: directories.configDirName,
                nativeConfigHome: directories.configHome,
                apiBase: "https://api.anthropic.com",
                model: snapshot.defaultModelID ?? "",
                sessionMode: .code, initialSessionId: nil, initialSessionTranscriptPath: nil, schedulerController: false,
                visionDelegationEnabled: snapshot.visionDelegationEnabled,
                appSandboxRoot: sandbox.path,
                projectCwd: fixture.guestCwd(),
                projectAdditionalDirectories: [],
                projectMountGrants: [],
                providerConfig: IosProviderConfigFfi(
                    providerProfilesJson: snapshot.providerProfilesJSON,
                    routingJson: snapshot.routingJSON
                ),
                mobileLinux: try mobileWorkspaceTestConfiguration(sandboxRoot: sandbox),
                physicalMemoryBytes: ProcessInfo.processInfo.physicalMemory,
                hostEnvironment: makeIosHostEnvironment(launchMode: .interactive)
            )

            let mediaHost = try IOSNativeMediaHostComposition(
                audioConfigurationJSON: try XCTUnwrap(AudioConfigurationStore.shared.mediaRuntimeConfigurationJSON)
            ).nativeHost
            let handle = try buildIosEngineWithConfig(
                config: config,
                listener: NoopEventListener(),
                mediaHost: mediaHost,
                share: ShareImpl(),
                notifications: NotificationImpl(),
                clipboard: ClipboardImpl(),
                permissions: NoopPermissionSink(),
                secureStorage: nil,
                deviceControl: nil
            )
            fixture.track(handle)
            let binding = try await mediaHost.updateAudioSessionContext(engine: handle)
            XCTAssertNotNil(binding, "A configured provider must retain its audio route")
        }

        func testModelDisplayGroupsOnlyInputByProviderAndPreservesReferences() {
            let references = [
                "openai/gpt-5.5",
                "openai/gpt-5.4-mini",
                "github-copilot/gpt-5.5",
                "deepseek/deepseek-flash",
            ]

            let sections = ModelDisplay.sections(for: references)

            XCTAssertEqual(sections.map(\.providerId), ["openai", "github-copilot", "deepseek"])
            XCTAssertEqual(sections.map(\.name), ["OpenAI", "GitHub Copilot", "DeepSeek"])
            XCTAssertEqual(sections.flatMap(\.models).map(\.reference), references)
            XCTAssertEqual(sections[0].models.map(\.name), ["GPT-5.5", "GPT-5.4 Mini"])
            XCTAssertEqual(sections[2].models.first?.name, "DeepSeek Flash")
        }

        func testModelDisplayKeepsSameWireModelDistinctAcrossProviders() {
            let sections = ModelDisplay.sections(for: [
                "openai/gpt-5.5",
                "github-copilot/gpt-5.5",
                "openai/gpt-5.5", // exact duplicate is safe to collapse
            ])
            let items = sections.flatMap(\.models)

            XCTAssertEqual(items.map(\.reference), [
                "openai/gpt-5.5",
                "github-copilot/gpt-5.5",
            ])
            XCTAssertEqual(items.map(\.modelId), ["gpt-5.5", "gpt-5.5"])
            XCTAssertEqual(Set(items.map(\.id)).count, 2)
        }

        func testModelDisplaySplitsOnlyFirstSlashForAggregatorModels() {
            let item = ModelDisplay.item(for: "openrouter/openai/gpt-5.5")

            XCTAssertEqual(item.providerId, "openrouter")
            XCTAssertEqual(item.modelId, "openai/gpt-5.5")
            XCTAssertEqual(item.reference, "openrouter/openai/gpt-5.5")
        }

        func testModelDisplayUsesStableKimiLabels() {
            let sections = ModelDisplay.sections(for: ["kimi/kimi-k3", "kimi-code/k3"])

            XCTAssertEqual(sections.first?.name, "Kimi")
            XCTAssertEqual(sections.first?.models.first?.name, "Kimi K3")
            XCTAssertEqual(sections.first?.models.first?.shortName, "K3")
            XCTAssertEqual(sections.last?.name, "Kimi Code")
            XCTAssertEqual(sections.last?.models.first?.name, "K3")
            XCTAssertEqual(
                Presets.llm.first(where: { $0.id == "kimi-code" })?.models.first,
                "k3.2-flash"
            )
        }

        /// End-to-end, KEYLESS:  build the engine, submit a prompt, and assert a
        /// terminal engine event is delivered to the listener over UniFFI.
        ///
        /// This single test exercises every hop of the SwiftUI→UniFFI→engine→
        /// listener path without a network success and without a secret.
        @MainActor
        func testKeylessSendPromptDeliversTerminalEvent() async throws {
            // The terminal-event expectation: the keyless turn streams a final
            // `.error` (or, defensively, a `.turnEnded`) to the listener.
            let terminal = expectation(description: "engine delivers a terminal ClientEvent to the listener")
            terminal.assertForOverFulfill = false
            let listener = CollectingListener(terminal: terminal)

            // The immutable kernel root is process-scoped; this case owns its
            // own Project and a drained, empty native account/config store.
            let fixture = try MobileWorkspaceNativeTestFixture(testCase: self)

            // Engine startup succeeds with an isolated, empty account store.
            // Local credentials cannot turn this into an upstream-success test.
            let handle: MobileEngineHandle
            let audioConfigurationJSON = AudioConfigurationStore.shared.mediaRuntimeConfigurationJSON
            let mediaHostComposition = try IOSNativeMediaHostComposition(
                audioConfigurationJSON: try XCTUnwrap(audioConfigurationJSON)
            )
            do {
                handle = try buildIosEngineWithConfig(config: try fixture.launchConfiguration(apiBase: ProcessInfo.processInfo.environment["ANTHROPIC_BASE_URL"]
                        ?? "https://api.anthropic.com", model: "claude-sonnet-4-20250514"), listener: listener,
                    mediaHost: mediaHostComposition.nativeHost,
                    share: ShareImpl(),
                    notifications: NotificationImpl(),
                    clipboard: ClipboardImpl(),
                    permissions: NoopPermissionSink(),
                    secureStorage: nil,
                    deviceControl: nil)
                fixture.track(handle)
            } catch {
                XCTFail("buildIosEngine must succeed keyless (handshake), got error: \(error)")
                return
            }

            // SUBMIT: per the binding contract this returns Ok — the turn is
            // spawned on the engine's owned runtime; a turn failure is NOT thrown
            // here, it streams to the listener as a `ClientEvent.error`.
            try await handle.submit(command: .sendPrompt(
                text: ClientTextDto(codeUnits: Array("Reply with exactly: hello from lingxi".utf16)),
                promptMode: nil,
                images: [],
                turnId: nil, visualizationContext: nil))

            // Wait for the streamed terminal event to reach the listener over the
            // UniFFI callback.  Generous timeout: the engine spins up its runtime
            // and the keyless turn round-trips to the (rejecting) model endpoint.
            await fulfillment(of: [terminal], timeout: 60)

            // PROOF: at least one real engine-originated event arrived on the
            // listener, and the keyless turn surfaced either a terminal `.error`
            // or the current adapter contract's `.turnEnded(model_error)`.
            let received = listener.events
            // Diagnostic: surface the real engine-originated event stream in the
            // test log (no secrets — these are ClientEvent kinds/messages).
            print("[P4] keyless ClientEvents received via UniFFI listener: "
                  + received.map { String(describing: $0) }.joined(separator: " | "))
            XCTAssertFalse(received.isEmpty,
                           "the listener must receive at least one ClientEvent over UniFFI")

            let errorEvents: [(ErrorKindDto, String)] = received.compactMap { ev in
                if case let .error(kind, message) = ev { return (kind, message.displayText) }
                return nil
            }
            let modelErrorEnds = received.compactMap { ev -> String? in
                if case let .turnEnded(_, stopReason, _) = ev,
                   stopReason == "model_error" {
                    return stopReason
                }
                return nil
            }
            XCTAssertFalse(errorEvents.isEmpty && modelErrorEnds.isEmpty,
                           """
                           keyless turn must deliver ClientEvent.error or turnEnded(model_error) \
                           (proves SwiftUI→UniFFI→engine→listener end to end). \
                           Received events: \(received.map { String(describing: $0) })
                           """)

            // The error must carry a human-readable message (engine-originated,
            // not an empty placeholder).  We do NOT assert the key value or print
            // any secret.
            if let (_, message) = errorEvents.first {
                XCTAssertFalse(message.isEmpty, "the terminal error must carry a message")
            }

            // REAL-CLIENT PROOF.  The terminal error must come from the real
            // `reqwest`+`rustls` transport (`platform_common::http::ReqwestHttp`)
            // wired into `IosPlatform`, NOT the old `platform-posix-minimal` SSE
            // stub.  We do this NEGATIVELY (hermetic-safe): assert the message is
            // not the stub signature.  This passes whether the network returned a
            // real `401` or a `connection failed: …` — both are the real client —
            // and fails only if the engine is still wired to the stub.
            for (_, message) in errorEvents {
                assertRealHttpAttempt(message)
            }

        }

        @MainActor
        func testPersistedMainHistoryUUIDsSurviveNativeResume() async throws {
            let fixture = try MobileWorkspaceNativeTestFixture(testCase: self)
            let sandbox = fixture.sandboxRoot
            let runtime = try mobileWorkspaceTestConfiguration(sandboxRoot: sandbox)
            let paths = try mobileUserDirectories(managedRoot: runtime.managedRoot)
            let cwd = fixture.guestCwd()
            // Real transcripts are bucketed by the stable Linux cwd.
            let projectName = String(cwd.map { $0.isASCII && $0.isLetter || $0.isASCII && $0.isNumber ? $0 : "-" })
            let directory = URL(fileURLWithPath: paths.configHome, isDirectory: true)
                .appendingPathComponent("projects/\(projectName)", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let sessionID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
            let userUUID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"
            let assistantUUID = "cccccccc-3333-4333-8333-cccccccccccc"
            let rows: [[String: Any]] = [
                ["type": "fixed-session-mode", "sessionId": sessionID, "sessionMode": "code", "instructionEpoch": 1],
                ["type": "user", "uuid": userUUID, "parentUuid": NSNull(),
                 "sessionId": sessionID, "timestamp": "2026-05-25T12:00:00.000Z",
                 "cwd": cwd, "version": "0.6.0", "isSidechain": false, "userType": "external",
                 "message": ["role": "user", "content": "same visible text"]],
                ["type": "assistant", "uuid": assistantUUID, "parentUuid": userUUID,
                 "sessionId": sessionID, "timestamp": "2026-05-25T12:00:01.000Z",
                 "cwd": cwd, "version": "0.6.0", "isSidechain": false,
                 "message": ["role": "assistant", "content": [["type": "text", "text": "same visible text"]]]]
            ]
            let jsonl = try rows.map { try JSONSerialization.data(withJSONObject: $0) }
                .reduce(into: Data()) { $0.append($1); $0.append(10) }
            let transcriptURL = directory.appendingPathComponent("\(sessionID).jsonl")
            try jsonl.write(to: transcriptURL)
            let listener = CollectingListener()
            let audioConfigurationJSON = AudioConfigurationStore.shared.mediaRuntimeConfigurationJSON
            let mediaHostComposition = try IOSNativeMediaHostComposition(
                audioConfigurationJSON: try XCTUnwrap(audioConfigurationJSON)
            )
            let handle = try buildIosEngineWithConfig(config: try fixture.launchConfiguration(apiBase: "https://api.anthropic.com", model: "claude-sonnet-4-20250514"), listener: listener, mediaHost: mediaHostComposition.nativeHost,
                share: ShareImpl(), notifications: NotificationImpl(),
                clipboard: ClipboardImpl(), permissions: NoopPermissionSink(),
                secureStorage: nil, deviceControl: nil)
            fixture.track(handle)
            try await handle.resumeWorkspaceSession(sessionId: sessionID, transcriptPath: transcriptURL.path)
            var restoredMessages: [MessageDto]?
            for _ in 0..<200 {
                restoredMessages = listener.events.compactMap { event -> [MessageDto]? in
                    guard case let .sessionResumed(id, _, messages) = event,
                          id == sessionID else { return nil }
                    return messages
                }.last
                if restoredMessages != nil { break }
                try await Task.sleep(for: .milliseconds(25))
            }
            XCTAssertEqual(restoredMessages?.map(\.transcriptUuid), [userUUID, assistantUUID],
                           "real disk history must retain each exact persisted UUID across UniFFI")
        }

        @MainActor
        func testSharedKernelColdResumeRetainsHostBackedGuestWorkspaceAndTranscript() async throws {
            let fixture = try MobileWorkspaceNativeTestFixture(testCase: self)
            let terminal = expectation(description: "the isolated keyless turn settles before cold resume")
            terminal.assertForOverFulfill = false
            let firstListener = CollectingListener(terminal: terminal)
            let mediaHost = try IOSNativeMediaHostComposition(
                audioConfigurationJSON: try XCTUnwrap(AudioConfigurationStore.shared.mediaRuntimeConfigurationJSON)
            ).nativeHost
            func build(listener: IosEventListener, sessionID: String? = nil,
                       source: String? = nil) throws -> MobileEngineHandle {
                fixture.track(try buildIosEngineWithConfig(
                    config: try fixture.launchConfiguration(apiBase: "https://api.anthropic.com",
                        model: "claude-sonnet-4-20250514", initialSessionId: sessionID,
                        initialSessionTranscriptPath: source),
                    listener: listener, mediaHost: mediaHost, share: ShareImpl(),
                    notifications: NotificationImpl(), clipboard: ClipboardImpl(),
                    permissions: NoopPermissionSink(), secureStorage: nil, deviceControl: nil))
            }
            var first: MobileEngineHandle? = try build(listener: firstListener)
            let owner = await first!.workspaceState()
            let nested = fixture.workspace().appendingPathComponent("nested", isDirectory: true)
            try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
            let guestCwd = fixture.guestCwd() + "/nested"
            try await first!.changeWorkspace(path: guestCwd, expectedSessionId: owner.sessionId)
            let moved = await first!.workspaceState()
            XCTAssertEqual(moved.cwd, guestCwd, "the real FFI filesystem must resolve this guest directory")
            try await first!.submit(command: .sendPrompt(
                text: ClientTextDto(codeUnits: Array("shared kernel guest resume fixture".utf16)),
                promptMode: nil, images: [], turnId: nil, visualizationContext: nil))
            await fulfillment(of: [terminal], timeout: 30)
            let userUUID = try XCTUnwrap(firstListener.events.compactMap { event -> String? in
                if case let .userTranscriptRowIdentity(_, uuid) = event { return uuid }
                return nil
            }.last)
            first = nil
            let released = await waitForMobileSessionRelease(lingxiHome: fixture.directories.configHome,
                                                            sessionId: owner.sessionId, timeoutMs: 8_000)
            XCTAssertTrue(released)
            guard released else { return }

            let guestPrefix = fixture.directories.guestHome + "/"
            let hostPrefix = fixture.directories.home + "/"
            let guestSource = owner.transcriptPath.hasPrefix(hostPrefix)
                ? guestPrefix + String(owner.transcriptPath.dropFirst(hostPrefix.count))
                : owner.transcriptPath
            XCTAssertTrue(guestSource.hasPrefix(guestPrefix))
            let resumedListener = CollectingListener()
            let resumed = try build(listener: resumedListener, sessionID: owner.sessionId, source: guestSource)
            let restored = await resumed.workspaceState()
            XCTAssertEqual(restored.sessionId, owner.sessionId)
            XCTAssertEqual(restored.cwd, guestCwd)
            var restoredMessages: [MessageDto]?
            for _ in 0..<200 {
                restoredMessages = resumedListener.events.compactMap { event -> [MessageDto]? in
                    if case let .sessionResumed(id, _, messages) = event, id == owner.sessionId { return messages }
                    return nil
                }.last
                if restoredMessages != nil { break }
                try await Task.sleep(for: .milliseconds(25))
            }
            XCTAssertEqual(restoredMessages?.filter { $0.transcriptUuid == userUUID }.count, 1,
                           "cold restore must read the exact persisted row through its host-backed guest source")
            withExtendedLifetime(resumed) {}
        }

        func testNativeWorkspaceFixtureRejectsOverlappingMutableOwners() throws {
            let first = try MobileWorkspaceNativeTestFixture(testCase: self)
            XCTAssertThrowsError(try MobileWorkspaceNativeTestFixture(testCase: self)) { error in
                XCTAssertTrue(error.localizedDescription.contains("Another native fixture"))
            }
            withExtendedLifetime(first) {}
        }

        /// The real catalog is readable before a provider is configured, but
        /// changing to an unauthenticated provider must fail without confirming
        /// a model switch. This test never reads developer credentials.
        @MainActor
        func testModelCatalogAndUnauthenticatedSwitchRoundTripKeyless() async throws {
            let gotList = expectation(description: "engine delivers a ModelList over the listener")
            let gotChanged = expectation(description: "an unauthenticated switch emits no ModelChanged")
            gotChanged.isInverted = true
            let listener = ModelListener(gotList: gotList, gotChanged: gotChanged)

            let fixture = try MobileWorkspaceNativeTestFixture(testCase: self)

            // SHIP-BLOCKER #2: build with an EMPTY model id — the engine must start
            // on `MobileConfig.default_model` (a real Anthropic wire id), never a
            // branded mock id. `build_ios_engine` only overrides default_model when
            // the passed id is non-empty, so "" exercises exactly that path.
            let handle: MobileEngineHandle
            let audioConfigurationJSON = AudioConfigurationStore.shared.mediaRuntimeConfigurationJSON
            let mediaHostComposition = try IOSNativeMediaHostComposition(
                audioConfigurationJSON: try XCTUnwrap(audioConfigurationJSON)
            )
            do {
                handle = try buildIosEngineWithConfig(config: try fixture.launchConfiguration(apiBase: ProcessInfo.processInfo.environment["ANTHROPIC_BASE_URL"]
                        ?? "https://api.anthropic.com", model: ""), listener: listener,
                    mediaHost: mediaHostComposition.nativeHost,
                    share: ShareImpl(),
                    notifications: NotificationImpl(),
                    clipboard: ClipboardImpl(),
                    permissions: NoopPermissionSink(),
                    secureStorage: nil,
                    deviceControl: nil)
                fixture.track(handle)
            } catch {
                XCTFail("buildIosEngine must succeed keyless with empty model, got: \(error)")
                return
            }

            // OUT-OF-BAND: ask for the catalog (not a text turn).
            try await handle.submit(command: .listModels)
            await fulfillment(of: [gotList], timeout: 30)

            guard let list = listener.modelList else {
                XCTFail("no ModelList received"); return
            }
            XCTAssertFalse(list.models.isEmpty, "ModelList must carry real model ids")
            // The reported active model (engine default) and the catalog must NOT be
            // the branded mock ids the apps used to hardcode (lx-72b, …). Sending a
            // branded id is precisely the SHIP-BLOCKER #2 bug.
            let mockIds: Set<String> = ["lx-72b", "lx-72b-r", "lx-32b", "lx-code"]
            XCTAssertFalse(mockIds.contains(list.current),
                           "active model must be a REAL engine id, not a branded mock id: \(list.current)")
            for id in list.models {
                XCTAssertFalse(mockIds.contains(id),
                               "catalog must contain only REAL engine ids, found mock id: \(id)")
            }

            let target = try XCTUnwrap(list.models.first(where: { $0 != list.current }),
                                       "the catalog must offer a distinct switch target")
            do {
                try await handle.submit(command: .setModel(model: target.clientTextDto))
                XCTFail("switching without configured credentials must be rejected")
            } catch let ClientError.Internal(message) {
                XCTAssertTrue(message.contains("all provider accounts are unavailable"), message)
            } catch {
                XCTFail("expected keyless account unavailability, got: \(error)")
            }
            await fulfillment(of: [gotChanged], timeout: 0.2)
            XCTAssertNil(listener.changedModel)
            let gotListAfterRejection = expectation(description: "same engine still answers a catalog request")
            listener.expectNextList(gotListAfterRejection)
            try await handle.submit(command: .listModels)
            await fulfillment(of: [gotListAfterRejection], timeout: 30)
            XCTAssertEqual(listener.modelList?.current, list.current, "a rejected switch must not change the active model")

        }

        /// Assert a terminal-error `message` is a REAL transport outcome, not the
        /// `platform-posix-minimal` stub.
        ///
        /// The stub's error is `connection failed: posix-minimal: SSE stub (Plan
        /// 17 wires the real client)` (and `… HTTP stub …` for the request path).
        /// The real client's error is either `non-success HTTP status 401: …`
        /// (request reached the host) or `connection failed: …` from `reqwest`
        /// (no route from the simulator).  We assert the stub's distinctive
        /// substrings are ABSENT — true for every real-client outcome, false only
        /// for the stub — so the test stays hermetic (no network success needed)
        /// while still proving the real client ran.
        private func assertRealHttpAttempt(
            _ message: String,
            file: StaticString = #filePath,
            line: UInt = #line
        ) {
            let stubMarkers = ["posix-minimal", "SSE stub", "HTTP stub"]
            for marker in stubMarkers {
                XCTAssertFalse(
                    message.contains(marker),
                    """
                    terminal error still carries the posix-minimal stub marker \
                    "\(marker)" — the engine is wired to the SSE/HTTP STUB, not the \
                    real reqwest+rustls client. message: \(message)
                    """,
                    file: file, line: line)
            }
        }
    }

#else

    /// If the engine bindings are not linked, fail loudly — P4 requires them.
    final class EngineRoundtripTests: XCTestCase {
        func testEngineBindingsMustBeLinked() {
            XCTFail("harness_runtimeFFI not importable — run scripts/build-xcframework.sh before testing")
        }
    }

#endif
