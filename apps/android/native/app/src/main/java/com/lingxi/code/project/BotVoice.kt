package com.lingxi.code.project

import com.lingxi.code.voice.audio.AudioCloudBinding
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.AudioSpeechPreference
import com.lingxi.code.voice.audio.AudioVoiceSelection
import org.json.JSONObject

/** Private to one project. Provider references are resolved by the session's audio service. */
data class BotVoice(
    val reply: String = "follow",
    val source: String = "inherit",
    val model: String = "",
    val voice: String = "",
    val profile: String = "",
    val rate: Double? = null,
) {
    val automatic: Boolean? get() = when (reply) {
        "voice" -> true
        "text" -> false
        else -> null
    }

    fun valid(): Boolean {
        fun ref(value: String, max: Int = 256) = value.length <= max && value == value.trim() &&
            "://" !in value && value.none { it.isISOControl() }
        return reply in setOf("follow", "voice", "text") && ref(model) && ref(profile) && ref(voice, 512) &&
            (rate == null || rate in 0.5..2.0) && when (source) {
                "inherit" -> profile.isEmpty() && model.isEmpty() && voice.isEmpty()
                "system" -> profile.isEmpty() && model.isEmpty()
                "offline" -> profile.isEmpty() && (voice.isEmpty() || model.isNotEmpty())
                "provider" -> profile.isNotBlank() && (rate == null || rate == 1.0)
                else -> false
            }
    }

    fun resolved(global: AudioConfigurationV4): AudioConfigurationV4 {
        require(valid())
        val provider = profile.ifEmpty { null }
        val selected = model.ifEmpty { null }
        val speech = if (source == "inherit") global.speech else AudioSpeechPreference(
            source = AudioSource(source),
            offlineModelId = selected.takeIf { source == "offline" },
            voice = voice.takeIf { it.isNotEmpty() }?.let { AudioVoiceSelection(AudioSource(source), it, selected, provider) },
            cloud = if (provider == null) AudioCloudBinding() else AudioCloudBinding("explicit_profile", provider, selected),
        )
        return global.copy(speech = speech, autoPlayReplies = automatic ?: global.autoPlayReplies,
            rate = if (speech.source == AudioSource.PROVIDER) 1.0 else rate ?: global.rate)
    }

    fun json(): JSONObject = JSONObject().put("version", 1).put("source", source).put("reply", reply)
        .put("model", model).put("voice", voice).put("profile", profile).put("rate", rate)

    companion object {
        fun decode(data: JSONObject): BotVoice {
            require(data.getInt("version") == 1)
            return BotVoice(data.getString("reply"), data.getString("source"), data.getString("model"),
                data.getString("voice"), data.getString("profile"), if (data.has("rate")) data.getDouble("rate") else null)
                .also { require(it.valid()) }
        }
    }
}
