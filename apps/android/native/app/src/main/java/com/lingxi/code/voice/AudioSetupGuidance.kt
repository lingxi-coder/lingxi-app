package com.lingxi.code.voice

import com.lingxi.code.R
import com.lingxi.code.settings.VoiceCapabilitySnapshot
import com.lingxi.code.settings.VoicePermissionStatus
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioReadiness
import com.lingxi.code.voice.audio.AudioSource
import java.util.Locale

/** Recovery copy is bounded and never exposes provider errors or credentials. */
enum class AudioSetupGuidance(val titleRes: Int, val detailRes: Int) {
    Permission(R.string.audio_guide_permission_title, R.string.audio_guide_permission_detail),
    Quota(R.string.audio_guide_quota_title, R.string.audio_guide_quota_detail),
    SystemInput(R.string.settings_voice_system_recognizer, R.string.voice_recognizer_unavailable_retry),
    SystemOutput(R.string.voice_section_system_tts, R.string.voice_no_playback_voice_available),
    OfflineInput(R.string.settings_voice_model_section, R.string.settings_voice_issue_offline_pack_required),
    OfflineLanguage(R.string.settings_voice_model_section, R.string.settings_voice_issue_offline_language_unsupported),
    Configuration(R.string.audio_guide_configuration_title, R.string.audio_guide_configuration_detail),
    Realtime(R.string.audio_guide_configuration_title, R.string.audio_realtime_unavailable),
    Retry(R.string.audio_guide_retry_title, R.string.audio_guide_retry_detail);

    companion object {
        fun fromError(kind: String = "", message: String = ""): AudioSetupGuidance? {
            val error = "$kind $message".lowercase(Locale.ROOT)
            if (error.contains("cancelled") || error.contains("canceled")) return null
            return when {
                error.contains("permission") || error.contains("denied") || error.contains("权限") || error.contains("權限") -> Permission
                listOf("quota_exhausted", "insufficient_quota", "quota exceeded", "quota exhausted", "out of quota", "额度已用尽", "額度已用盡")
                    .any(error::contains) -> Quota
                error.contains("429") || error.contains("rate limit") || error.contains("rate_limited") -> Retry
                error.contains("authentication") || error.contains("needs_auth") -> Configuration
                listOf("unsupported", "not supported", "unavailable", "model", "configuration", "language", "systemunavailable", "模型", "配置", "语言", "語言")
                    .any(error::contains) -> Configuration
                else -> Retry
            }
        }
    }
}

/** Report only the failed operation. Automatic has already tried its local fallbacks. */
internal fun VoiceCapabilitySnapshot.setupGuidance(
    voice: AudioConfigurationV4, realtime: Boolean = false, flow: Boolean = false,
): AudioSetupGuidance {
    if (realtime) return providerRealtime?.accountIssue?.let { AudioSetupGuidance.fromError(message = it.message) }
        ?: AudioSetupGuidance.Realtime
    val input = !recognitionSupported || recognitionReadiness == AudioReadiness.UNAVAILABLE
    if (!input && (!flow || (speechSupported && speechReadiness != AudioReadiness.UNAVAILABLE))) return AudioSetupGuidance.Configuration
    val source = if (input) voice.recognition.source else voice.speech.source
    val route = if (input) recognitionRoute else speechRoute
    if (source == AudioSource.PROVIDER) {
        val provider = if (input) providerRecognition else providerSpeech
        val binding = if (input) voice.recognition.cloud else voice.speech.cloud
        if (binding.binding != "explicit_profile" || provider?.profileId == binding.profileId) {
            provider?.accountIssue?.let { return AudioSetupGuidance.fromError(message = it.message) ?: AudioSetupGuidance.Configuration }
        }
    }
    return when {
        input && microphonePermission == VoicePermissionStatus.Denied -> AudioSetupGuidance.Permission
        source == AudioSource.SYSTEM -> if (input) AudioSetupGuidance.SystemInput else AudioSetupGuidance.SystemOutput
        route?.reason in listOf("noCompatibleOfflineModel", "offlineModelUnsupportedLanguage") -> AudioSetupGuidance.OfflineLanguage
        input && route?.reason in listOf("offlineModelNotInstalled", "offlineModelUnknown") -> AudioSetupGuidance.OfflineInput
        else -> AudioSetupGuidance.Configuration
    }
}

/** Standard Flow requires both legs. Realtime owns its own audio routes. */
internal fun VoiceCapabilitySnapshot.flowSetupGuidance(
    voice: AudioConfigurationV4,
    quotaBlocked: Boolean,
): AudioSetupGuidance? {
    if (quotaBlocked) return AudioSetupGuidance.Quota
    val realtime = voice.conversation.mode == "realtime"
    val ready = if (realtime) providerRealtime?.available == true
        else recognitionSupported && speechSupported &&
            recognitionReadiness != AudioReadiness.UNAVAILABLE && speechReadiness != AudioReadiness.UNAVAILABLE
    return if (ready) null else setupGuidance(voice, realtime, flow = true)
}
