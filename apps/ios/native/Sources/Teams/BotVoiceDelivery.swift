// Mirrors packages/teams/bot-voice.ts. This does not grant access or start playback.
enum BotVoiceDelivery: String, Sendable {
    case none, text, voice, live

    static func resolve(version: Int, reply: String, input: String, state: String, available: Bool) -> Self {
        guard state == "approved" else { return .none }
        guard version == 1, available, ["follow", "text", "voice"].contains(reply) else { return .text }
        if input == "call" { return .live }
        guard ["voice_message", "text", "dictation", "audio_file"].contains(input) else { return .text }
        return reply == "voice" || (reply == "follow" && input == "voice_message") ? .voice : .text
    }
}
