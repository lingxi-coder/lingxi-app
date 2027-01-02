import Foundation

extension BotVoice {
    mutating func selectProfile(_ id: String) {
        guard profile != id else { return }
        profile = id
        model = ""
        voice = ""
    }

    mutating func selectModel(_ id: String) {
        guard model != id else { return }
        model = id
        voice = ""
    }
}

/// The catalog is ephemeral. The Bot stores only the selected identifiers, never credentials or account metadata.
struct BotVoiceCatalog {
    struct Option: Identifiable, Equatable {
        let id: String
        let label: String
    }
    var models: [Option] = []
    var voices: [Option] = []
    var effectiveModel = ""
    var unavailable = false
    var issue: AudioAccountIssue?

    static func unique(_ options: [Option]) -> [Option] {
        var seen = Set<String>()
        return options.filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
    }

    static func provider(_ draft: BotVoice, capability: IOSAudioCloudCapability) -> Self {
        let route = capability.availableRoute
        guard route.kind == .speech, route.profileId == draft.profile else { return Self(unavailable: true) }
        let models = unique(route.modelIds.compactMap { $0.map { Option(id: $0, label: $0) } })
        let model = route.defaultModelId ?? ""
        guard route.supported, route.readiness == "ready", route.modelIds.contains(route.defaultModelId),
              draft.model.isEmpty || model == draft.model else {
            return Self(models: models, unavailable: true, issue: capability.accountIssue)
        }
        return Self(models: models, voices: unique(capability.voices.map { Option(id: $0, label: $0) }), effectiveModel: model)
    }

    func missing(_ draft: BotVoice) -> Bool {
        unavailable || (!draft.model.isEmpty && !models.contains { $0.id == draft.model }) ||
            (!draft.voice.isEmpty && (draft.model != effectiveModel || !voices.contains { $0.id == draft.voice }))
    }

    func select(_ id: String, for draft: inout BotVoice) {
        if id.isEmpty { draft.voice = ""; return }
        guard !unavailable, voices.contains(where: { $0.id == id }) else { return }
        // The audio service verifies a named voice against an exact model, including the resolved default.
        if draft.model.isEmpty { draft.model = effectiveModel }
        draft.voice = id
    }

    @MainActor static func local(_ draft: BotVoice, capability: VoiceCapabilityModel) -> Self {
        switch draft.source {
        case "system":
            let voices = capability.voices.compactMap { voice -> Option? in
                guard voice.source == .system, voice.id.hasPrefix("system:") else { return nil }
                return Option(id: String(voice.id.dropFirst("system:".count)), label: "\(voice.name) · \(voice.language)")
            }
            return Self(voices: unique(voices))
        case "offline":
            let ready = capability.offlineModels(for: .tts).filter { $0.state == .ready }
            let selected = ready.first { $0.id == draft.model }
            return Self(models: ready.map { Option(id: $0.id, label: $0.displayName) },
                        voices: unique(selected?.model.voices.map { Option(id: $0.id, label: "\($0.displayName) · \($0.language)") } ?? []),
                        effectiveModel: draft.model, unavailable: ready.isEmpty)
        default: return Self()
        }
    }
}
