// Generated from resources/voice/audio-config-schema.json and audio-config-fixtures.json.
// Do not edit by hand; run node resources/voice/scripts/generate-audio-config.mjs.
package com.lingxi.code.voice.audio

const val AUDIO_CONFIGURATION_SCHEMA_VERSION: Int = 4
const val AUDIO_LANGUAGE_AUTO: String = "auto"
const val AUDIO_MIN_RATE: Double = 0.5
const val AUDIO_MAX_RATE: Double = 2.0
const val AUDIO_DEFAULT_RATE: Double = 1.0

@JvmInline
value class AudioSource(val value: String) {
    companion object {
        val AUTOMATIC = AudioSource("automatic")
        val SYSTEM = AudioSource("system")
        val PROVIDER = AudioSource("provider")
        val OFFLINE = AudioSource("offline")
    }
}

enum class AudioProviderKind { RECOGNITION, SPEECH }
enum class AudioReadiness { AVAILABLE, PERMISSION_REQUIRED, DENIED, UNAVAILABLE }
enum class AudioRouteStatus { READY, PERMISSION_REQUIRED, UNAVAILABLE, INVALID_REQUEST }
enum class AudioFallbackFailure { PERMISSION, UNAVAILABLE, BUSY, CANCELLED, TIMEOUT, INVALID_REQUEST, NO_SPEECH, NATIVE_FAILURE }

data class AudioVoiceSelection(
    val source: AudioSource,
    val id: String,
    val modelId: String? = null,
    val profileId: String? = null,
)

data class AudioCloudBinding(val binding: String = "follow_session", val profileId: String? = null, val modelId: String? = null, val workspaceId: String? = null)
data class AudioConversationPreference(val mode: String = "agent", val cloud: AudioCloudBinding = AudioCloudBinding(), val voice: AudioVoiceSelection? = null, val interaction: String = "turn_based")
data class AudioProviderContext(val profileId: String)
data class AudioProviderCapability(val profileId: String, val providerId: String, val kind: AudioProviderKind, val supported: Boolean, val readiness: String, val defaultModelId: String?, val modelIds: List<String?>)

data class AudioRecognitionPreference(
    val source: AudioSource = AudioSource.AUTOMATIC,
    val offlineModelId: String? = null,
    val cloud: AudioCloudBinding = AudioCloudBinding(),
)

data class AudioSpeechPreference(
    val source: AudioSource = AudioSource.AUTOMATIC,
    val offlineModelId: String? = null,
    val voice: AudioVoiceSelection? = null,
    val cloud: AudioCloudBinding = AudioCloudBinding(),
)

data class AudioConfigurationV4(
    val schemaVersion: Int = AUDIO_CONFIGURATION_SCHEMA_VERSION,
    val recognition: AudioRecognitionPreference = AudioRecognitionPreference(),
    val speech: AudioSpeechPreference = AudioSpeechPreference(),
    val language: String = AUDIO_LANGUAGE_AUTO,
    val rate: Double = AUDIO_DEFAULT_RATE,
    val autoPlayReplies: Boolean = false,
    val conversation: AudioConversationPreference = AudioConversationPreference(),
)

data class AudioOfflineModelAvailability(
    val id: String,
    val kind: AudioProviderKind,
    val languages: List<String>,
    val installed: Boolean,
    val voiceIds: List<String>? = null,
)

data class AudioRouteRequest(
    val kind: AudioProviderKind,
    val source: AudioSource,
    val offlineModelId: String?,
    val voice: AudioVoiceSelection?,
    val language: String,
    val systemStatus: AudioReadiness,
    val offlineModels: List<AudioOfflineModelAvailability>,
    val systemVoiceIds: List<String>? = null,
    val cloud: AudioCloudBinding = AudioCloudBinding(),
    val sessionContext: AudioProviderContext? = null,
    val providerCapabilities: List<AudioProviderCapability> = emptyList(),
) {
    constructor(
        kind: AudioProviderKind,
        preference: AudioRecognitionPreference,
        language: String,
        systemStatus: AudioReadiness,
        offlineModels: List<AudioOfflineModelAvailability>,
        systemVoiceIds: List<String>? = null,
        voiceOverride: AudioVoiceSelection? = null,
        sessionContext: AudioProviderContext? = null,
        providerCapabilities: List<AudioProviderCapability> = emptyList(),
    ) : this(kind, preference.source, preference.offlineModelId, voiceOverride, language, systemStatus, offlineModels, systemVoiceIds, preference.cloud, sessionContext, providerCapabilities)

    constructor(
        kind: AudioProviderKind,
        preference: AudioSpeechPreference,
        language: String,
        systemStatus: AudioReadiness,
        offlineModels: List<AudioOfflineModelAvailability>,
        systemVoiceIds: List<String>? = null,
        voiceOverride: AudioVoiceSelection? = null,
        sessionContext: AudioProviderContext? = null,
        providerCapabilities: List<AudioProviderCapability> = emptyList(),
    ) : this(kind, preference.source, preference.offlineModelId, voiceOverride ?: preference.voice, language, systemStatus, offlineModels, systemVoiceIds, preference.cloud, sessionContext, providerCapabilities)
}

data class AudioRouteResolution(
    val requested: RequestedAudioRoute,
    val effective: EffectiveAudioRoute?,
    val status: AudioRouteStatus,
    val reason: String,
    val fallbackReason: String? = null,
)

data class RequestedAudioRoute(val source: AudioSource, val offlineModelId: String?, val voice: AudioVoiceSelection?)
data class EffectiveAudioRoute(val source: AudioSource, val modelId: String?, val voiceId: String?, val profileId: String? = null, val providerId: String? = null)

object AudioConfigurationNormalizer {
    val defaults = AudioConfigurationV4()

    fun normalize(value: Any?): AudioConfigurationV4 {
        val raw = value.asStringMap()
        if ((raw["schemaVersion"] as? Number)?.toDouble() != AUDIO_CONFIGURATION_SCHEMA_VERSION.toDouble()) return defaults
        val recognitionRaw = raw["recognition"].asStringMap()
        val speechRaw = raw["speech"].asStringMap()
        val recognition = AudioRecognitionPreference(source(recognitionRaw["source"]), modelId(recognitionRaw["offlineModelId"]), cloud(recognitionRaw["cloud"]))
        var speech = AudioSpeechPreference(source(speechRaw["source"]), modelId(speechRaw["offlineModelId"]), voice(speechRaw["voice"]), cloud(speechRaw["cloud"]))
        return AudioConfigurationV4(
            recognition = recognition,
            speech = speech,
            language = language(raw["language"]),
            rate = rate(raw["rate"]),
            autoPlayReplies = raw["autoPlayReplies"] == true,
            conversation = raw["conversation"].asStringMap().let { AudioConversationPreference(it["mode"] as? String ?: "agent", cloud(it["cloud"]), voice(it["voice"]), it["interaction"] as? String ?: "turn_based") },
        )
    }

    private fun cloud(value: Any?): AudioCloudBinding = value.asStringMap().let { AudioCloudBinding(it["binding"] as? String ?: "follow_session", modelId(it["profileId"]), modelId(it["modelId"]), modelId(it["workspaceId"])) }
    private fun source(value: Any?): AudioSource {
        val text = (value as? String)?.trim().orEmpty()
        return AudioSource(text.ifEmpty { "automatic" })
    }
    private fun modelId(value: Any?): String? = (value as? String)?.takeIf { it.isNotEmpty() }
    private fun language(value: Any?): String {
        val text = (value as? String)?.trim().orEmpty()
        return if (text.isEmpty() || text.equals(AUDIO_LANGUAGE_AUTO, true)) AUDIO_LANGUAGE_AUTO else text
    }
    private fun rate(value: Any?): Double {
        val number = (value as? Number)?.toDouble()?.takeIf { it.isFinite() } ?: AUDIO_DEFAULT_RATE
        return number.coerceIn(AUDIO_MIN_RATE, AUDIO_MAX_RATE)
    }
    private fun voice(value: Any?): AudioVoiceSelection? {
        val raw = value.asStringMap()
        val id = raw["id"] as? String ?: return null
        if (id.isEmpty()) return null
        val selectedSource = source(raw["source"])
        if (selectedSource == AudioSource.PROVIDER) return AudioVoiceSelection(selectedSource, id, modelId(raw["modelId"]), modelId(raw["profileId"]))
        if (selectedSource == AudioSource.OFFLINE) {
            return AudioVoiceSelection(selectedSource, id, modelId(raw["modelId"]))
        }
        return AudioVoiceSelection(selectedSource, id)
    }

}

private fun Any?.asStringMap(): Map<String, Any?> = (this as? Map<*, *>)
    ?.entries
    ?.filter { it.key is String }
    ?.associate { it.key as String to it.value }
    ?: emptyMap()

fun resolveAudioLanguage(configured: String, deviceLocale: String?): String {
    val selected = configured.trim()
    if (selected.isNotEmpty() && !selected.equals(AUDIO_LANGUAGE_AUTO, true)) return selected
    return deviceLocale?.trim()?.takeIf { it.isNotEmpty() } ?: "en-US"
}

private fun audioLanguageMatches(supported: List<String>, requested: String): Boolean {
    val language = requested.lowercase()
    return supported.any { candidate ->
        val normalized = candidate.lowercase()
        language == normalized || language.startsWith("$normalized-")
    }
}

private fun AudioRouteRequest.requested() = RequestedAudioRoute(source, offlineModelId, voice)
private fun audioUnavailable(request: AudioRouteRequest, reason: String, status: AudioRouteStatus = AudioRouteStatus.UNAVAILABLE) =
    AudioRouteResolution(request.requested(), null, status, reason)

private fun audioSystemRoute(request: AudioRouteRequest, voice: AudioVoiceSelection?): AudioRouteResolution {
    if (request.systemStatus == AudioReadiness.AVAILABLE || request.systemStatus == AudioReadiness.PERMISSION_REQUIRED) {
        val voiceId = voice?.id?.takeUnless { it == "default" }
        if (voiceId != null && request.systemVoiceIds != null && voiceId !in request.systemVoiceIds) return audioUnavailable(request, "systemVoiceUnknown")
        val status = if (request.systemStatus == AudioReadiness.AVAILABLE) AudioRouteStatus.READY else AudioRouteStatus.PERMISSION_REQUIRED
        return AudioRouteResolution(request.requested(), EffectiveAudioRoute(AudioSource.SYSTEM, null, voiceId), status, if (status == AudioRouteStatus.READY) "ready" else "systemPermissionRequired")
    }
    return audioUnavailable(request, if (request.systemStatus == AudioReadiness.DENIED) "systemDenied" else "systemUnavailable")
}

private fun audioOfflineRoute(request: AudioRouteRequest, modelId: String?, voice: AudioVoiceSelection?): AudioRouteResolution {
    val model: AudioOfflineModelAvailability
    if (modelId != null) {
        model = request.offlineModels.firstOrNull { it.id == modelId } ?: return audioUnavailable(request, "offlineModelUnknown")
        if (model.kind != request.kind) return audioUnavailable(request, "offlineModelKindMismatch")
        if (!audioLanguageMatches(model.languages, request.language)) return audioUnavailable(request, "offlineModelUnsupportedLanguage")
        if (!model.installed) return audioUnavailable(request, "offlineModelNotInstalled")
    } else {
        val compatible = request.offlineModels.filter { it.kind == request.kind && audioLanguageMatches(it.languages, request.language) }
        model = compatible.firstOrNull { it.installed } ?: return audioUnavailable(request, if (compatible.isEmpty()) "noCompatibleOfflineModel" else "offlineModelNotInstalled")
    }
    if (voice?.source == AudioSource.OFFLINE) {
        if (voice.modelId != model.id) return audioUnavailable(request, "offlineModelConflict", AudioRouteStatus.INVALID_REQUEST)
        if (model.voiceIds != null && voice.id !in model.voiceIds) return audioUnavailable(request, "offlineVoiceUnknown")
    }
    return AudioRouteResolution(request.requested(), EffectiveAudioRoute(AudioSource.OFFLINE, model.id, voice?.takeIf { it.source == AudioSource.OFFLINE }?.id), AudioRouteStatus.READY, "ready")
}

private fun audioProviderRoute(request: AudioRouteRequest, cloud: AudioCloudBinding, voice: AudioVoiceSelection?): AudioRouteResolution {
    if (cloud.binding != "follow_session" && cloud.binding != "explicit_profile") return audioUnavailable(request, "providerBindingInvalid", AudioRouteStatus.INVALID_REQUEST)
    val profileId = (if (cloud.binding == "follow_session") request.sessionContext?.profileId else cloud.profileId)?.takeIf { it.isNotBlank() } ?: return audioUnavailable(request, if (cloud.binding == "follow_session") "sessionProfileRequired" else "providerProfileRequired")
    val capability = request.providerCapabilities.firstOrNull { it.profileId == profileId && it.kind == request.kind }?.takeIf { it.supported } ?: return audioUnavailable(request, "providerOperationUnsupported")
    if (capability.readiness != "ready") return audioUnavailable(request, if (capability.readiness == "unreachable") "providerUnreachable" else "providerConfigurationRequired")
    val modelId = cloud.modelId ?: capability.defaultModelId
    if (modelId !in capability.modelIds) return audioUnavailable(request, "providerModelUnsupported")
    if (voice != null && (voice.source != AudioSource.PROVIDER || voice.profileId != profileId || voice.modelId != modelId)) return audioUnavailable(request, "providerVoiceScopeMismatch", AudioRouteStatus.INVALID_REQUEST)
    return AudioRouteResolution(request.requested(), EffectiveAudioRoute(AudioSource.PROVIDER, modelId, voice?.id, profileId, capability.providerId), AudioRouteStatus.READY, "ready")
}

fun resolveAudioRoute(request: AudioRouteRequest): AudioRouteResolution {
    if (request.language.isBlank() || request.language.equals(AUDIO_LANGUAGE_AUTO, true)) return audioUnavailable(request, "languageUnresolved", AudioRouteStatus.INVALID_REQUEST)
    val source = request.source
    val voice = request.voice.takeIf { request.kind == AudioProviderKind.SPEECH }
    if (source == AudioSource.PROVIDER) return audioProviderRoute(request, request.cloud, voice)
    if (source != AudioSource.AUTOMATIC && source != AudioSource.SYSTEM && source != AudioSource.OFFLINE) return audioUnavailable(request, "unsupportedSource")
    if (voice != null && voice.source != AudioSource.SYSTEM && voice.source != AudioSource.OFFLINE) return audioUnavailable(request, "unsupportedVoiceSource", AudioRouteStatus.INVALID_REQUEST)
    if (voice != null && source != AudioSource.AUTOMATIC && voice.source != source) return audioUnavailable(request, "voiceSourceMismatch", AudioRouteStatus.INVALID_REQUEST)
    if (voice?.source == AudioSource.OFFLINE && request.offlineModelId != null && request.offlineModelId != voice.modelId) return audioUnavailable(request, "offlineModelConflict", AudioRouteStatus.INVALID_REQUEST)
    if (source == AudioSource.SYSTEM || (source == AudioSource.AUTOMATIC && voice?.source == AudioSource.SYSTEM)) return audioSystemRoute(request, voice?.takeIf { it.source == AudioSource.SYSTEM })
    if (source == AudioSource.OFFLINE || (source == AudioSource.AUTOMATIC && voice?.source == AudioSource.OFFLINE)) {
        return audioOfflineRoute(request, voice?.takeIf { it.source == AudioSource.OFFLINE }?.modelId ?: request.offlineModelId, voice)
    }
    val provider = audioProviderRoute(request, AudioCloudBinding(), null)
    if (provider.status == AudioRouteStatus.READY) return provider
    val system = audioSystemRoute(request, null)
    if (system.status == AudioRouteStatus.READY || system.status == AudioRouteStatus.PERMISSION_REQUIRED) return system
    return audioOfflineRoute(request, request.offlineModelId, null).copy(fallbackReason = system.reason)
}

fun isAudioFallbackAllowed(failure: AudioFallbackFailure, operationStarted: Boolean): Boolean =
    !operationStarted && (failure == AudioFallbackFailure.PERMISSION || failure == AudioFallbackFailure.UNAVAILABLE)
