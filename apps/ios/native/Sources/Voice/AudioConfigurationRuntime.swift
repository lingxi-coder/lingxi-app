import AVFoundation
import Foundation
import Speech

/// `Locale.identifier` uses underscores on some Apple releases. The generated
/// resolver consumes BCP-47 tags, so normalize only the platform-provided
/// locale input and leave an explicitly saved language untouched.
func resolveAudioLanguageForNativeDevice(
    configured: String,
    deviceLocale: String = Locale.autoupdatingCurrent.identifier
) -> String {
    resolveAudioLanguage(
        configured: configured,
        deviceLocale: deviceLocale.replacingOccurrences(of: "_", with: "-")
    )
}

/// Keep AVFoundation objects on the discovery thread. Only the identifiers and
/// immutable metadata crosses back to the UI for voice selection.
struct SystemSpeechInventory: Sendable {
    let identifiers: [String]
    let defaultLanguage: String?

    struct Voice: Sendable {
        let identifier: String
        let name: String
        let language: String
        let quality: Int
    }

    private(set) var voices: [Voice] = []
    static let didRefresh = Notification.Name("SystemSpeechInventory.didRefresh")
    static let pending = SystemSpeechInventory(identifiers: [], defaultLanguage: nil)

    static func discover(language: String) -> Self {
        let voices = AVSpeechSynthesisVoice.speechVoices().map {
            Voice(identifier: $0.identifier, name: $0.name, language: $0.language, quality: $0.quality.rawValue)
        }
        let ids = voices.map(\.identifier)
        let hasDefault = ids.isEmpty && AVSpeechSynthesisVoice(language: language) != nil
        return Self(identifiers: ids, defaultLanguage: hasDefault ? language : nil, voices: voices)
    }

    func readiness(for language: String) -> AudioReadiness {
        !identifiers.isEmpty || defaultLanguage == language ? .available : .unavailable
    }
}

/// Resolves an immutable device-local configuration snapshot at operation
/// admission. This keeps UI capture and engine callbacks on the same v4 route
/// semantics without having either surface mutate preferences as a side effect.
@MainActor
enum AudioConfigurationRuntime {
    static func snapshot() -> AudioConfigurationSnapshot {
        AudioConfigurationStore.shared.snapshot
    }

    static func route(
        kind: AudioProviderKind,
        snapshot: AudioConfigurationSnapshot,
        languageOverride: String? = nil,
        voiceOverride: String? = nil,
        speechInventory: SystemSpeechInventory? = nil,
        includeProvider: Bool = true
    ) -> AudioRouteResolution {
        let language = resolveAudioLanguageForNativeDevice(
            configured: languageOverride ?? snapshot.configuration.language,
            deviceLocale: Locale.autoupdatingCurrent.identifier
        )
        let offlineModels = GeneratedVoiceModelCatalog.all.compactMap { model -> AudioOfflineModelAvailability? in
            let installed = VoiceModelFiles.modelRoot(for: model) != nil
            switch model.kind {
            case .stt:
                return AudioOfflineModelAvailability(
                    id: model.id,
                    kind: .recognition,
                    languages: model.languages,
                    installed: installed
                )
            case .tts:
                return AudioOfflineModelAvailability(
                    id: model.id,
                    kind: .speech,
                    languages: model.languages,
                    installed: installed,
                    voiceIds: model.voices.map(\.id)
                )
            default:
                return nil
            }
        }

        switch kind {
        case .recognition:
            let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language))
            let readiness: AudioReadiness
            if recognizer?.isAvailable != true {
                readiness = .unavailable
            } else {
                switch SFSpeechRecognizer.authorizationStatus() {
                case .authorized: readiness = .available
                case .notDetermined: readiness = .permissionRequired
                case .denied, .restricted: readiness = .denied
                @unknown default: readiness = .unavailable
                }
            }
            return resolveAudioRoute(AudioRouteRequest(
                kind: .recognition,
                preference: snapshot.configuration.recognition,
                language: language,
                systemStatus: readiness,
                offlineModels: offlineModels,
                sessionContext: includeProvider ? IOSAudioProviderService.shared.routeContext : nil,
                providerCapabilities: includeProvider ? IOSAudioProviderService.shared.routeCapabilities : []
            ))
        case .speech:
            // Admission runs on the main actor. A cold system voice daemon can
            // block indefinitely, so only the service's background refresh may query it.
            let voices = speechInventory ?? IOSAudioService.shared.speechInventory
            return resolveAudioRoute(AudioRouteRequest(
                kind: .speech,
                preference: speechPreferenceForCall(
                    snapshot.configuration.speech,
                    voiceOverride: voiceOverride
                ),
                language: language,
                systemStatus: voices.readiness(for: language),
                offlineModels: offlineModels,
                systemVoiceIds: voices.identifiers,
                voiceOverride: parseVoiceOverride(voiceOverride, preference: snapshot.configuration.speech),
                sessionContext: includeProvider ? IOSAudioProviderService.shared.routeContext : nil,
                providerCapabilities: includeProvider ? IOSAudioProviderService.shared.routeCapabilities : []
            ))
        }
    }

    static func speechPreferenceForCall(
        _ saved: AudioSpeechPreference,
        voiceOverride: String?
    ) -> AudioSpeechPreference {
        guard isDefaultVoiceOverride(voiceOverride) else { return saved }
        return AudioSpeechPreference(
            source: saved.source,
            offlineModelId: saved.offlineModelId,
            cloud: saved.cloud
        )
    }

    static func parseVoiceOverride(_ value: String?, preference: AudioSpeechPreference) -> AudioVoiceSelection? {
        guard let value else { return nil }
        let normalizedValue = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if isDefaultVoiceOverride(normalizedValue) { return nil }
        return AudioVoiceSelection(source: preference.source == .offline ? .offline : .system, id: normalizedValue, modelId: preference.source == .offline ? preference.offlineModelId ?? preference.voice?.modelId : nil)
    }

    private static func isDefaultVoiceOverride(_ value: String?) -> Bool {
        guard let value else { return false }
        switch value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "default", "auto": return true
        default: return false
        }
    }
}
