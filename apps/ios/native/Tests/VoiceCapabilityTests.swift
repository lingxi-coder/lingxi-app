import AVFoundation
import XCTest
@testable import LingxiCode

@MainActor
final class VoiceCapabilityTests: XCTestCase {
    private var defaults: UserDefaults!
    private var suiteName: String!

    func testListeningLimitMatchesDesktopAndRejectsUnknownPreferences() {
        let supported = [15, 30, 60, 120, 180, 300, 600]
        XCTAssertEqual(VoiceInputLimit.options, supported)
        for seconds in supported { XCTAssertEqual(VoiceInputLimit.normalized(seconds), seconds) }
        for invalid in [-1, 0, 61, Int.max] { XCTAssertEqual(VoiceInputLimit.normalized(invalid), 600) }
    }

    override func setUp() {
        super.setUp()
        suiteName = "VoiceCapabilityTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    func testConcurrentDownloadsObserveProgressWithoutRetainingSettings() async throws {
        var pending: [String: CheckedContinuation<Void, Never>] = [:]
        let store = VoiceModelStore(downloadOverride: { entry in
            await withCheckedContinuation { pending[entry.id] = $0 }
        })
        guard let speech = GeneratedVoiceModelCatalog.all.first(where: {
            $0.kind == .tts && !$0.voices.isEmpty && !store.state(for: $0.id).isReady
        }), let recognition = GeneratedVoiceModelCatalog.all.first(where: {
            $0.kind == .stt && !store.state(for: $0.id).isReady
        }) else { throw XCTSkip("Needs two uninstalled models") }
        defer {
            store.cancel(speech.id)
            store.cancel(recognition.id)
            pending.values.forEach { $0.resume() }
        }
        let ready = expectation(description: "Only the successful download changes availability")
        ready.assertForOverFulfill = true
        let observer = NotificationCenter.default.addObserver(
            forName: VoiceModelStore.didChangeNotification, object: nil, queue: .main
        ) { notification in
            if notification.object as? VoiceModelStore === store { ready.fulfill() }
        }
        defer { NotificationCenter.default.removeObserver(observer) }

        var settings: VoiceCapabilityModel? = VoiceCapabilityModel(defaults: defaults, modelStore: store)
        weak var released = settings
        settings?.setLanguage(try XCTUnwrap(speech.languages.first))
        settings?.installOfflineModel(speech.id)
        settings?.installOfflineModel(recognition.id)
        XCTAssertEqual(settings?.modelStates[speech.id], .queued)
        XCTAssertEqual(settings?.modelStates[recognition.id], .queued)
        for _ in 0..<200 where pending.count != 2 { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(pending.count, 2)
        try XCTUnwrap(pending.removeValue(forKey: speech.id)).resume()
        await fulfillment(of: [ready], timeout: 2)
        XCTAssertEqual(settings?.modelStates[speech.id], .ready)
        XCTAssertTrue(settings?.voices.contains { $0.id.hasPrefix("offline:\(speech.id):") } == true)
        settings = nil
        XCTAssertNil(released, "Outstanding downloads must not retain the settings model")
        let reopened = VoiceCapabilityModel(defaults: defaults, modelStore: store)
        XCTAssertEqual(reopened.modelStates[recognition.id], .queued)
        reopened.cancelOfflineModel(recognition.id)
        XCTAssertEqual(reopened.modelStates[recognition.id], .notInstalled)
        try XCTUnwrap(pending.removeValue(forKey: recognition.id)).resume()
        await Task.yield()
        XCTAssertEqual(reopened.modelStates[recognition.id], .notInstalled)
    }

    func testRecordingReplyPinsCredentialAndSeparatesCancellationFromErrors() {
        let first = AudioPromptBinding(sessionId: "s", profileId: "account.A", accountScope: "generation-1")
        let rotated = AudioPromptBinding(sessionId: "s", profileId: "account.A", accountScope: "generation-2")
        XCTAssertNotEqual(first, rotated)
        XCTAssertNil(AudioPromptBinding(sessionId: "s", profileId: "pool", accountScope: "unbound").pin)
        XCTAssertNil(AudioPromptBinding.replyMessage(CancellationError()))
        XCTAssertNil(AudioPromptBinding.replyMessage(AudioServiceFailure.cancelled))
        for issue in [AudioAccountIssue.quota, .rateLimited, .authentication] {
            XCTAssertEqual(AudioPromptBinding.replyMessage(AudioServiceFailure.nativeFailure(issue.message)), issue.message)
        }
        XCTAssertEqual(AudioPromptBinding.replyMessage(AudioServiceFailure.unavailable), String(localized: "audio_reply_failed"))
    }

    func testRouteAvailabilityUsesLocalizedLabels() {
        let model = VoiceCapabilityModel(defaults: defaults)
        XCTAssertEqual(model.availabilityLabel("offlineModelNotInstalled"), String(localized: "audio_model_not_installed"))
        for reason in ["noCompatibleOfflineModel", "offlineModelUnsupportedLanguage"] {
            XCTAssertEqual(model.availabilityLabel(reason), String(localized: "settings_voice_issue_offline_language_unsupported"))
        }
        XCTAssertEqual(model.availabilityLabel("systemDenied"), String(localized: "voice_permission_denied_label"))
        XCTAssertEqual(model.availabilityLabel("providerBindingInvalid"), String(localized: "audio_configuration_required"))
        XCTAssertEqual(model.availabilityLabel("unknownReason"), String(localized: "voice_temporarily_unavailable"))
    }

    func testPreferencesPersistWithoutProviderSecrets() {
        let model = VoiceCapabilityModel(defaults: defaults)

        model.setLanguage(VoiceCapabilityModel.automaticLanguageIdentifier)
        model.setMode(.automatic)
        model.setSpeed(1.4)
        model.setAutoPlay(true)

        let restored = VoiceCapabilityModel(defaults: defaults)
        XCTAssertEqual(restored.language, VoiceCapabilityModel.automaticLanguageIdentifier)
        XCTAssertEqual(restored.mode, .automatic)
        XCTAssertEqual(restored.speed, 1.4, accuracy: 0.001)
        XCTAssertTrue(restored.autoPlay)
        XCTAssertNil(defaults.string(forKey: "apiKey"))
    }

    func testOfflineVoiceChangeUpdatesModelAndSourceChangeClearsStaleModel() throws {
        let store = AudioConfigurationStore(defaults: defaults)
        var initial = store.configuration
        initial.speech = AudioSpeechPreference(
            source: .offline,
            offlineModelId: "old-tts-model",
            voice: AudioVoiceSelection(source: .offline, id: "old-voice", modelId: "old-tts-model")
        )
        _ = try store.save(initial, expectedRevision: store.revision)
        let model = VoiceCapabilityModel(defaults: defaults, store: store)

        model.setVoice("offline:new-tts-model:new-voice")
        XCTAssertEqual(model.configurationSnapshot.configuration.speech.offlineModelId, "new-tts-model")
        XCTAssertEqual(model.configurationSnapshot.configuration.speech.voice?.id, "new-voice")

        model.setSpeechMode(.system)
        XCTAssertEqual(model.configurationSnapshot.configuration.speech.source, .system)
        XCTAssertNil(model.configurationSnapshot.configuration.speech.offlineModelId)
        XCTAssertNil(model.configurationSnapshot.configuration.speech.voice)
    }

    private var fixtureVoices: SystemSpeechInventory {
        let voice = SystemSpeechInventory.Voice(
            identifier: "fixture.system.voice", name: "Fixture", language: "en-US", quality: 1
        )
        return .init(identifiers: [voice.identifier], defaultLanguage: nil, voices: [voice])
    }

    func testSystemDefaultTtsSelectionProducesPcm() async throws {
        // Measure synthesis with actual voices once the simulator's speech daemon
        // is ready. Cold admission and cancellation have separate loader tests.
        let language = resolveAudioLanguageForNativeDevice(configured: AudioConfigurationStore(defaults: defaults).configuration.language)
        // A cold simulator can spend several minutes enumerating VoiceDB assets.
        // Keep the real service's operation budget and PCM assertions below intact.
        let inventory = await SystemSpeechInventoryLoader.shared.snapshot(language: language, timeout: .seconds(240))
        guard inventory?.readiness(for: language) == .available else {
            return XCTFail("The simulator must provide a system speech voice for the PCM integration test")
        }
        let completed = expectation(description: "system default TTS completes")
        var result: IOSAudioOperationResult?
        let service = IOSAudioService(
            configurationStore: AudioConfigurationStore(defaults: defaults),
            serviceEpoch: 81,
            onInvalidation: { _ in }
        )
        let request = IOSAudioOperationRequest(
            identity: IOSAudioOperationIdentity(
                id: UUID().uuidString.lowercased(),
                generation: 1,
                serviceEpoch: 81
            ),
            owner: .ui(instanceID: "system-default-tts-test"),
            initiator: nil,
            timeoutBudgetMs: 30_000,
            maxPayloadBytes: service.maximumPayloadBytes ?? maxAudioPayloadBytes(),
            operation: .synthesize(text: "hello", language: nil, rate: nil, voice: nil)
        )
        let task = Task { @MainActor in
            result = await service.execute(request)
            completed.fulfill()
        }
        await fulfillment(of: [completed], timeout: 35)

        guard let result else {
            task.cancel()
            XCTFail("Default system TTS must finish within its bounded cold-start budget")
            return
        }
        guard case let .synthesized(pcm, sampleRateHz) = result else {
            return XCTFail("Default system TTS should return bounded PCM from the app AudioService; result: \(result)")
        }

        XCTAssertFalse(pcm.isEmpty)
        XCTAssertGreaterThan(sampleRateHz, 0)
        XCTAssertEqual(pcm.count % MemoryLayout<Int16>.size, 0)
        XCTAssertLessThanOrEqual(pcm.count, Int(request.maxPayloadBytes))
    }

    func testReadinessDifferentiatesPermissionsAndUnavailableCapabilities() {
        let readiness = VoiceCapabilityModel.buildConfigurationReadiness(
            speechConfigured: true,
            ttsConfigured: true,
            speechAuthorization: .denied,
            microphonePermissionStatus: .undetermined,
            recognizerAvailable: false,
            hasConfiguredVoice: false,
            systemVoicesAvailable: true
        )

        XCTAssertFalse(readiness.speechReady)
        XCTAssertFalse(readiness.ttsReady)
        XCTAssertTrue(readiness.issues.contains {
            $0.component == .speech && $0.kind == .permissionDenied
        })
        XCTAssertTrue(readiness.issues.contains {
            $0.component == .microphone && $0.kind == .permissionUndetermined
        })
        XCTAssertTrue(readiness.issues.contains {
            $0.component == .speech && $0.kind == .unavailable
        })
        XCTAssertTrue(readiness.issues.contains {
            $0.component == .tts && $0.kind == .unavailable
        })
    }

    func testReadinessAllowsDictationAndFlowWhenConfigurationAndRuntimeAreReady() {
        let readiness = VoiceCapabilityModel.buildConfigurationReadiness(
            speechConfigured: true,
            ttsConfigured: true,
            speechAuthorization: .authorized,
            microphonePermissionStatus: .granted,
            recognizerAvailable: true,
            hasConfiguredVoice: true,
            systemVoicesAvailable: true
        )

        XCTAssertTrue(readiness.isReadyForDictation)
        XCTAssertTrue(readiness.isReadyForFlow)
        XCTAssertNil(readiness.message)
        XCTAssertTrue(readiness.issues.isEmpty)
    }

    func testSavingConfigurationPreservesRequestedSystemDefault() throws {
        let model = VoiceCapabilityModel(defaults: defaults, initialSpeechInventory: fixtureVoices)
        XCTAssertNotNil(model.selectedVoice)

        let readiness = model.saveConfiguration()

        XCTAssertTrue(readiness.speechConfigured)
        XCTAssertTrue(readiness.ttsConfigured)
        XCTAssertEqual(model.configurationSnapshot.configuration.speech.source, .automatic)
        XCTAssertNil(model.configurationSnapshot.configuration.speech.voice)
        XCTAssertEqual(model.speechRoutePreview.effective?.source, .system)
        XCTAssertNil(model.speechRoutePreview.effective?.voiceId)
    }

    func testSpeechAdmissionUsesTheCurrentServiceInventory() {
        let snapshot = AudioConfigurationSnapshot(
            configuration: AudioConfigurationV4(
                recognition: AudioRecognitionPreference(source: .system),
                speech: AudioSpeechPreference(source: .system)
            ),
            revision: 4
        )
        let inventory = IOSAudioService.shared.speechInventory
        XCTAssertEqual(
            AudioConfigurationRuntime.route(kind: .speech, snapshot: snapshot, includeProvider: false),
            AudioConfigurationRuntime.route(kind: .speech, snapshot: snapshot, speechInventory: inventory, includeProvider: false)
        )
    }

    func testPerCallDefaultVoiceOverridesClearOnlyTheFixedVoice() throws {
        let voice = SystemSpeechInventory.Voice(
            identifier: "fixture.system.voice", name: "Fixture", language: "en-US", quality: 1
        )
        let inventory = SystemSpeechInventory(identifiers: [voice.identifier], defaultLanguage: nil)
        let saved = AudioSpeechPreference(
            source: .system,
            offlineModelId: "saved-offline-model",
            voice: AudioVoiceSelection(source: .system, id: voice.identifier)
        )

        for override in ["default", "auto"] {
            let preference = AudioConfigurationRuntime.speechPreferenceForCall(
                saved,
                voiceOverride: override
            )
            XCTAssertEqual(preference.source, saved.source)
            XCTAssertEqual(preference.offlineModelId, saved.offlineModelId)
            XCTAssertNil(preference.voice)
        }
        XCTAssertEqual(
            AudioConfigurationRuntime.speechPreferenceForCall(saved, voiceOverride: nil).voice,
            saved.voice
        )

        let snapshot = AudioConfigurationSnapshot(
            configuration: AudioConfigurationV4(
                recognition: AudioRecognitionPreference(source: .system),
                speech: saved,
                language: voice.language
            ),
            revision: 4
        )
        let storedRoute = AudioConfigurationRuntime.route(kind: .speech, snapshot: snapshot, speechInventory: inventory)
        XCTAssertEqual(storedRoute.effective?.voiceId, voice.identifier)

        for override in ["default", "auto"] {
            let route = AudioConfigurationRuntime.route(
                kind: .speech,
                snapshot: snapshot,
                voiceOverride: override,
                speechInventory: inventory
            )
            XCTAssertEqual(route.effective?.source, .system)
            XCTAssertNil(route.effective?.voiceId)
        }
    }

    func testSaveStatusKeepsBlockingReadinessIssueVisible() {
        let readiness = VoiceConfigurationReadiness(
            speechConfigured: true,
            ttsConfigured: true,
            speechReady: false,
            ttsReady: true,
            issues: [
                .init(
                    component: .speech,
                    kind: .permissionDenied,
                    message: "语音识别权限已关闭，请前往系统设置开启"
                ),
            ]
        )

        let message = VoiceCapabilityModel.configurationSaveMessage(for: readiness)

        XCTAssertTrue(message.contains("已保存"))
        XCTAssertTrue(message.contains("语音识别权限已关闭"))
    }

    func testStoppingPreviewCancelsPlaybackAndClearsPreviewState() async {
        let player = CapabilityBlockingSpeechPlayer()
        let playback = VoicePreviewPlayback(player: player)
        let model = VoiceCapabilityModel(defaults: defaults, previewPlayback: playback, initialSpeechInventory: fixtureVoices)
        XCTAssertNotNil(model.selectedVoice)

        let previewTask = Task { @MainActor in await model.preview() }
        for _ in 0..<100 where player.requests.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(model.isPreviewing)
        XCTAssertEqual(player.requests.count, 1)

        await model.stopPreview()
        await previewTask.value

        XCTAssertFalse(model.isPreviewing)
        XCTAssertGreaterThanOrEqual(player.stopCalls, 1)
    }

    func testChangingChoicesPersistsImmediately() throws {
        let model = VoiceCapabilityModel(defaults: defaults, initialSpeechInventory: fixtureVoices)
        XCTAssertNotNil(model.selectedVoice)

        model.setMode(.onDevice)
        XCTAssertEqual(model.configurationSnapshot.configuration.recognition.source, .offline)
        let offlineRevision = model.configurationRevision
        model.setMode(.automatic)
        XCTAssertEqual(model.configurationSnapshot.configuration.recognition.source, .automatic)
        XCTAssertGreaterThan(model.configurationRevision, offlineRevision)

        let alternativeVoice = try XCTUnwrap(model.voices.first { $0.id.hasPrefix("system:") && $0.id != model.voiceIdentifier })
        model.setVoice(alternativeVoice.id)
        let selected = try XCTUnwrap(model.configurationSnapshot.configuration.speech.voice)
        XCTAssertEqual(selected.source, .system)
        XCTAssertEqual(selected.id, String(alternativeVoice.id.dropFirst("system:".count)))

        let savedConfiguration = model.configurationSnapshot.configuration
        let reloaded = VoiceCapabilityModel(defaults: defaults)
        XCTAssertEqual(reloaded.configurationSnapshot.configuration, savedConfiguration)
    }

    func testReloadFromDefaultsReadsExternalConfigurationChanges() throws {
        let writer = VoiceCapabilityModel(defaults: defaults, initialSpeechInventory: fixtureVoices)
        XCTAssertNotNil(writer.selectedVoice)
        let reader = VoiceCapabilityModel(defaults: defaults)

        writer.setLanguage("en-US")
        writer.setMode(.automatic)
        writer.saveConfiguration()
        reader.reloadFromDefaults()

        XCTAssertEqual(reader.language, "en-US")
        XCTAssertEqual(reader.mode, .automatic)
        XCTAssertFalse(reader.voiceIdentifier.isEmpty)
    }

    func testFirstRunVoiceLanguageFollowsSystemUntilUserOverridesIt() {
        let capability = VoiceCapabilityModel(defaults: defaults)

        XCTAssertEqual(capability.language, VoiceCapabilityModel.automaticLanguageIdentifier)
        XCTAssertNil(defaults.string(forKey: "voiceLanguage"))
    }

    func testAutomaticLanguageResolvesCurrentLocaleIdentifier() {
        let resolved = VoiceCapabilityModel.resolvedRecognitionLocaleIdentifier(
            configuredLanguage: VoiceCapabilityModel.automaticLanguageIdentifier,
            currentLocale: Locale(identifier: "en_US")
        )

        XCTAssertEqual(resolved, "en-US")
    }

    func testEffectiveRecognitionStatusExplainsOnlineFallbackWhenOnDeviceUnavailable() {
        let status = VoiceCapabilityModel.buildEffectiveRecognitionStatus(
            mode: .onDevice,
            requestedLanguage: "ja-JP",
            currentLocale: Locale(identifier: "zh_CN"),
            recognizerAvailable: true,
            onDeviceAvailable: false,
            speechAuthorization: .authorized,
            microphoneGranted: true
        )

        XCTAssertEqual(status.modeLabel, "系统在线回退")
        XCTAssertEqual(status.fallbackReason, "当前语言不支持设备端识别")
        XCTAssertTrue(status.detail.contains("回退"))
    }

    func testUnavailableRecognizerDoesNotClaimOnlineFallback() {
        let status = VoiceCapabilityModel.buildEffectiveRecognitionStatus(
            mode: .onDevice,
            requestedLanguage: "ja-JP",
            currentLocale: Locale(identifier: "zh_CN"),
            recognizerAvailable: false,
            onDeviceAvailable: false,
            speechAuthorization: .authorized,
            microphoneGranted: true
        )

        XCTAssertEqual(status.modeLabel, "暂不可用")
        XCTAssertEqual(status.fallbackReason, "当前系统语言的识别器暂不可用")
        XCTAssertFalse(status.detail.contains("回退"))
    }

    func testPermissionDiagnosticsDifferentiateUndeterminedAndDenied() {
        XCTAssertEqual(
            VoiceCapabilityModel.speechPermissionDiagnostic(.notDetermined),
            VoicePermissionDiagnostic(label: "待授权", detail: "首次使用时会请求语音识别权限")
        )
        XCTAssertEqual(
            VoiceCapabilityModel.microphonePermissionDiagnostic(.denied),
            VoicePermissionDiagnostic(label: "已拒绝", detail: "请在系统设置中开启麦克风权限")
        )
    }

    func testSpeedIsClampedToSupportedRange() {
        let model = VoiceCapabilityModel(defaults: defaults)

        model.setSpeed(0.1)
        XCTAssertEqual(model.speed, 0.5)

        model.setSpeed(5)
        XCTAssertEqual(model.speed, 2)
    }

    func testUtteranceRateUsesPersistedMultiplier() {
        XCTAssertEqual(
            VoiceCapabilityModel.utteranceRate(from: 1),
            AVSpeechUtteranceDefaultSpeechRate,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            VoiceCapabilityModel.utteranceRate(from: 0.1),
            AVSpeechUtteranceDefaultSpeechRate * 0.5,
            accuracy: 0.0001
        )
    }

    func testHoldCaptureStartsImmediatelyAndReleaseFinishesSameSession() async {
        let session = StubVoiceTranscriptionSession(transcript: "hello")
        let capture = VoiceCapture(makeSession: { session })
        let completed = expectation(description: "transcript delivered")
        var result: VoiceCaptureResult?

        capture.start { value in
            result = value
            completed.fulfill()
        }
        XCTAssertEqual(capture.phase, .listening)

        await Task.yield()
        XCTAssertEqual(session.transcribeCalls, 1)
        XCTAssertNil(session.automaticEndpointAfterSilence)

        capture.finish()
        XCTAssertEqual(capture.phase, .finishing)
        XCTAssertEqual(session.finishCalls, 1)

        await fulfillment(of: [completed], timeout: 1)
        XCTAssertEqual(result, .transcript("hello"))
        XCTAssertEqual(capture.phase, .idle)
        XCTAssertEqual(session.cancelCalls, 0)
    }

    func testCancelledHoldStopsSessionAndNeverDeliversTranscript() async {
        let session = StubVoiceTranscriptionSession(transcript: "must not submit")
        let capture = VoiceCapture(makeSession: { session })
        var deliveredResults: [VoiceCaptureResult] = []

        capture.start { deliveredResults.append($0) }
        await Task.yield()
        capture.cancel()
        await Task.yield()

        XCTAssertEqual(capture.phase, .idle)
        XCTAssertEqual(session.cancelCalls, 1)
        XCTAssertTrue(deliveredResults.isEmpty)
    }

    func testRevokedAudioRouteSettlesCaptureWithoutSubmittingATranscript() async {
        let session = StubVoiceTranscriptionSession(transcript: "must not submit")
        let capture = VoiceCapture(makeSession: { session })
        let completed = expectation(description: "route revocation settles microphone")
        var deliveredResults: [VoiceCaptureResult] = []
        capture.start { deliveredResults.append($0); completed.fulfill() }
        await Task.yield()
        session.cancelRecognition()
        await fulfillment(of: [completed], timeout: 2)
        XCTAssertEqual(deliveredResults, [.failed(String(localized: "voice_turn_cancelled_retry"))])
        XCTAssertEqual(capture.phase, .idle)
    }

    func testStartingNewCaptureCancelsPreviousSessionAndIgnoresItsLateResult() async {
        let first = StubVoiceTranscriptionSession(transcript: "stale", ignoresCancellation: true)
        let second = StubVoiceTranscriptionSession(transcript: "fresh")
        var sessions: [StubVoiceTranscriptionSession] = [first, second]
        let capture = VoiceCapture(makeSession: { sessions.removeFirst() })
        var deliveredResults: [VoiceCaptureResult] = []

        capture.start { deliveredResults.append($0) }
        await Task.yield()
        let freshDelivery = expectation(description: "the replacement capture delivers its transcript")
        capture.start { result in
            deliveredResults.append(result)
            freshDelivery.fulfill()
        }
        await Task.yield()

        XCTAssertEqual(first.cancelCalls, 1)
        first.finishRecording()
        await Task.yield()
        second.finishRecording()
        await fulfillment(of: [freshDelivery], timeout: 2)

        XCTAssertEqual(deliveredResults, [.transcript("fresh")])
    }

    func testVoiceHoldGesturePolicyCancelsOnlyAfterUpwardThreshold() {
        XCTAssertFalse(VoiceHoldGesturePolicy.shouldCancel(verticalTranslation: -71))
        XCTAssertTrue(VoiceHoldGesturePolicy.shouldCancel(verticalTranslation: -72))
        XCTAssertFalse(VoiceHoldGesturePolicy.shouldCancel(verticalTranslation: 120))
    }
}

@MainActor
private final class StubVoiceTranscriptionSession: VoiceTranscriptionSession {
    private let transcript: String
    private let ignoresCancellation: Bool
    private var continuation: CheckedContinuation<String, Error>?
    private var pendingFinish = false
    private var pendingCancellation = false

    private(set) var transcribeCalls = 0
    private(set) var finishCalls = 0
    private(set) var cancelCalls = 0
    private(set) var automaticEndpointAfterSilence: Duration?

    init(transcript: String, ignoresCancellation: Bool = false) {
        self.transcript = transcript
        self.ignoresCancellation = ignoresCancellation
    }

    func transcribe(
        language _: String?,
        automaticEndpointAfterSilence: Duration?
    ) async throws -> String {
        transcribeCalls += 1
        self.automaticEndpointAfterSilence = automaticEndpointAfterSilence
        return try await withCheckedThrowingContinuation { continuation in
            if pendingCancellation {
                continuation.resume(throwing: CancellationError())
            } else if pendingFinish {
                continuation.resume(returning: transcript)
            } else {
                self.continuation = continuation
            }
        }
    }

    func finishRecording() {
        finishCalls += 1
        pendingFinish = true
        continuation?.resume(returning: transcript)
        continuation = nil
    }

    func cancelRecognition() {
        cancelCalls += 1
        guard !ignoresCancellation else { return }
        pendingCancellation = true
        continuation?.resume(throwing: CancellationError())
        continuation = nil
    }
}

@MainActor
private final class CapabilityBlockingSpeechPlayer: VoiceSpeechPlaying {
    private(set) var requests: [VoiceSpeechRequest] = []
    private(set) var stopCalls = 0
    private var continuation: CheckedContinuation<Void, Never>?

    func speak(_ request: VoiceSpeechRequest) async throws -> VoiceSpeechPlaybackOutcome {
        requests.append(request)
        await withCheckedContinuation { continuation = $0 }
        try Task.checkCancellation()
        return .completed
    }

    func openStream(configuration: VoiceSpeechConfiguration, managesAudioSession: Bool) async throws -> any VoiceSpeechStreamingSession {
        throw AudioServiceFailure.unsupported
    }

    func stop() {
        stopCalls += 1
        continuation?.resume()
        continuation = nil
    }
}
