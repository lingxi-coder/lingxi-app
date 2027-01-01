import Foundation
import SwiftUI

/// Per-Bot output preferences. No provider credentials or resolved audio snapshots are persisted.
struct BotVoice: Codable, Equatable, Sendable {
    var version = 1
    var reply = "follow", source = "inherit", model = "", voice = "", profile = ""
    var rate: Double?
    var automatic: Bool? { reply == "follow" ? nil : reply == "voice" }

    var valid: Bool {
        func ref(_ s: String, max: Int = 256) -> Bool {
            s.utf16.count <= max && !s.contains("://") && s.rangeOfCharacter(from: .controlCharacters) == nil &&
                s == s.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard version == 1, ["follow", "voice", "text"].contains(reply), ref(model), ref(profile), ref(voice, max: 512),
              rate.map({ (0.5...2.0).contains($0) }) != false else { return false }
        switch source {
        case "inherit": return profile.isEmpty && model.isEmpty && voice.isEmpty
        case "system": return profile.isEmpty && model.isEmpty
        case "offline": return profile.isEmpty && (voice.isEmpty || !model.isEmpty)
        case "provider": return !profile.isEmpty && (rate == nil || rate == 1)
        default: return false
        }
    }

    func resolved(_ global: AudioConfigurationSnapshot) -> AudioConfigurationSnapshot {
        var value = global.configuration
        if source != "inherit" {
            let route = AudioSource(rawValue: source)
            let selected = model.isEmpty ? nil : model
            let cloud = profile.isEmpty ? AudioCloudBinding() :
                AudioCloudBinding(binding: "explicit_profile", profileId: profile, modelId: selected)
            value.speech = AudioSpeechPreference(source: route, offlineModelId: route == .offline ? selected : nil,
                voice: voice.isEmpty ? nil : AudioVoiceSelection(source: route, id: voice, modelId: selected, profileId: cloud.profileId),
                cloud: cloud)
        }
        value.autoPlayReplies = automatic ?? value.autoPlayReplies
        value.rate = value.speech.source == .provider ? 1 : rate ?? value.rate
        return AudioConfigurationSnapshot(configuration: value, revision: global.revision)
    }
}

extension EnvironmentValues {
    @Entry var botVoice: BotVoice? = nil
}
