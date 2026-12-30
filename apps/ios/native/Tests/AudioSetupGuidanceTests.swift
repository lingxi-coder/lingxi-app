import XCTest
@testable import LingxiCode

final class AudioSetupGuidanceTests: XCTestCase {
    @MainActor
    func testOfflineChoicesSeparateKindsAndRestoreSelections() {
        let suite = "AudioSetupGuidanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = VoiceCapabilityModel(defaults: defaults)
        XCTAssertTrue(model.offlineModels(for: .stt).allSatisfy { $0.model.kind == .stt })
        XCTAssertTrue(model.offlineModels(for: .tts).allSatisfy { $0.model.kind == .tts })
        model.setOfflineModel("sherpa.zipformer-zh-14m-mobile", for: .stt)
        model.setOfflineModel("sherpa.melo-zh-en", for: .tts)
        let restored = VoiceCapabilityModel(defaults: defaults)
        XCTAssertEqual(restored.configurationSnapshot.configuration.recognition.offlineModelId, "sherpa.zipformer-zh-14m-mobile")
        XCTAssertEqual(restored.configurationSnapshot.configuration.speech.offlineModelId, "sherpa.melo-zh-en")
        restored.setOfflineModel("sherpa.melo-zh-en", for: .stt)
        XCTAssertEqual(restored.configurationSnapshot.configuration.recognition.offlineModelId, "sherpa.zipformer-zh-14m-mobile")
        XCTAssertNotNil(restored.errorMessage)
    }

    func testScopedAndMixedAudioFailures() {
        XCTAssertNil(AudioAccountIssue.failure(["message": "quota exhausted HTTP 429"]))
        XCTAssertNil(AudioAccountIssue.displayedIssue("401 authentication"))
        var error: [String: Any] = ["kind": "all_accounts_unavailable", "accounts": [
            ["accountId": "A", "reasonCode": "quota_exhausted"], ["accountId": "B", "reasonCode": "rate_limited"]]]
        XCTAssertEqual(AudioAccountIssue.failure(error, selected: "A"), .quota)
        XCTAssertEqual(AudioAccountIssue.failure(error, selected: "B"), .rateLimited)
        XCTAssertEqual(AudioAccountIssue.failure(error), .unavailable)
        error["accounts"] = [["reasonCode": "quota_exhausted"], ["reasonCode": "quota_exhausted"]]
        XCTAssertEqual(AudioAccountIssue.failure(error), .quota)
        XCTAssertEqual(AudioAccountIssue.failure(["reasonCode": "needs_auth", "message": "HTTP 429"]), .authentication)
        XCTAssertEqual(AudioAccountIssue.failure(["reasonCode": "rate_limited", "message": "quota exceeded"]), .rateLimited)
        XCTAssertEqual(AudioSetupGuidance.forPhase(.configurationRequired, message: AudioAccountIssue.quota.message), .quota)
    }

    @MainActor
    func testAccountSwitchPreservesModelsAndDoesNotReusePriorHealth() throws {
        let a = #"{"supported":true,"readiness":"ready","accountIssue":"quota_exhausted","profileId":"account.A","modelId":"m","models":[{"id":"m","voices":[{"id":"v"}]}]}"#
        let b = #"{"supported":true,"readiness":"ready","profileId":"account.B","modelId":"m","models":[{"id":"m","voices":[{"id":"v"}]}]}"#
        let blocked = try IOSAudioProviderService.parseCapability(a, kind: .speech, profileID: "account.A")
        XCTAssertEqual(blocked.accountIssue, .quota)
        XCTAssertEqual(blocked.route.readiness, "ready")
        XCTAssertEqual(blocked.availableRoute.readiness, "unavailable")
        XCTAssertEqual(blocked.voices, ["v"])
        let ready = try IOSAudioProviderService.parseCapability(b, kind: .speech, profileID: "account.B")
        XCTAssertNil(ready.accountIssue)
        XCTAssertEqual(ready.availableRoute.readiness, "ready")
        XCTAssertEqual(ready.route.profileId, "account.B")
        let error = #"{"error":{"kind":"provider_error","reasonCode":"quota_exhausted","message":"extra-detail"}}"#
        XCTAssertThrowsError(try IOSAudioProviderService.parseCapability(error, kind: .speech, profileID: "account.B")) { failure in
            XCTAssertEqual(AudioSetupGuidance.fromError(failure.localizedDescription), .quota)
            XCTAssertFalse(failure.localizedDescription.contains("extra-detail"))
        }
    }

    func testVoiceProfilesSeparateSameNamedAccountsAndKeepGenericProvider() {
        let profile = ProviderLaunchProfile(settingsID: "p", id: "openai", presetID: "", providerType: "", displayName: "OpenAI",
            baseURL: "", modelID: "", enabled: true, isDefault: false, apiKeyEnv: "", connections: [])
        func row(_ id: String, enabled: Bool = true) -> ProviderAccount {
            ProviderAccount(accountId: id, providerId: "openai", displayName: "same", authKind: "api_key",
                executionBindingId: "openai", enabled: enabled, userPriority: 0, configRevision: 1, identityGeneration: 1,
                credentialRef: .init(storeScope: "home"))
        }
        let rows = VoiceProfileOption.choices([profile], accounts: [row("a"), row("b"), row("c", enabled: false)])
        XCTAssertEqual(rows.map(\.id), ["openai", "account.a", "account.b"])
        XCTAssertNotEqual(rows[1].displayName, rows[2].displayName)
        XCTAssertEqual(VoiceProfileOption.choices([profile], accounts: [row("b"), row("a")])[1], rows[2])
    }

    func testRecoveriesNeverUseRawProviderErrors() {
        XCTAssertEqual(AudioSetupGuidance.fromError("HTTP 429 secret-token"), .retry)
        XCTAssertEqual(AudioSetupGuidance.fromError("permission_denied"), .permission)
        XCTAssertEqual(AudioSetupGuidance.fromError("unsupported provider"), .configuration)
        XCTAssertEqual(AudioSetupGuidance.fromError("model_missing"), .configuration)
        XCTAssertEqual(AudioSetupGuidance.fromError("no_speech"), .retry)
        XCTAssertNil(AudioSetupGuidance.fromError("cancelled"))
        XCTAssertFalse(AudioSetupGuidance.quota.detail.contains("secret-token"))
    }

    func testGuidanceOnlyReplacesThePanelAtTerminalRecoveryStates() {
        XCTAssertEqual(AudioSetupGuidance.forPhase(.configurationRequired, message: ""), .configuration)
        XCTAssertEqual(AudioSetupGuidance.forPhase(.configurationRequired, message: "", realtime: true), .realtime)
        XCTAssertEqual(AudioSetupGuidance.forPhase(.failed, message: "429"), .retry)
        let phases: [VoiceInteractionPhase] = [.paused, .requestingPermission, .listening, .recognizing, .thinking, .speaking, .interrupting]
        for phase in phases {
            XCTAssertNil(AudioSetupGuidance.forPhase(phase, message: "unavailable"))
        }
    }
}
