package com.lingxi.code.teams

// Mirrors packages/teams/bot-voice.ts. This does not grant access or start playback.
internal enum class BotVoiceDelivery {
    NONE, TEXT, VOICE, LIVE;

    companion object {
        fun resolve(version: Int, reply: String, input: String, state: String, available: Boolean): BotVoiceDelivery {
            if (state != "approved") return NONE
            if (version != 1 || !available || reply !in listOf("follow", "text", "voice")) return TEXT
            if (input == "call") return LIVE
            if (input !in listOf("voice_message", "text", "dictation", "audio_file")) return TEXT
            return if (reply == "voice" || (reply == "follow" && input == "voice_message")) VOICE else TEXT
        }
    }
}
