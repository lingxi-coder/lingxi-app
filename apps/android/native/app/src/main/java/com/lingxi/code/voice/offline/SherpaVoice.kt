package com.lingxi.code.voice.offline

import com.lingxi.code.voice.audio.AudioDriverException
import com.lingxi.code.voice.audio.DeviceAudioError
import com.lingxi.code.voice.audio.DeviceAudioErrorKind
import com.lingxi.code.voice.audio.RealtimeSpeechCallbacks
import com.lingxi.code.voice.audio.RealtimeSpeechSession
import kotlinx.coroutines.CancellationException

/**
 * Facade over the offline sherpa-onnx STT/TTS for a chosen language pack. The
 * 心流 orb uses this when a pack is downloaded; otherwise it falls back to the
 * system SpeechRecognizer / TextToSpeech. Recognizers are heavy to build, so
 * they're loaded lazily and cached. Any native failure (missing .so / bad model)
 * is swallowed → the caller falls back to the system voice.
 */
object SherpaVoice {
    // Leave room for the largest current model of each kind while idle.
    private val sttCache = OfflineModelCache(128L * 1024 * 1024, SherpaStt::close)
    private val ttsCache = OfflineModelCache(192L * 1024 * 1024, SherpaTts::close)

    internal fun <R> changeInstallation(entry: GeneratedOfflineModelEntry, change: () -> R): R =
        when (entry.kind) {
            GeneratedModelKind.Stt -> sttCache.changeInstallation(entry.id, change)
            GeneratedModelKind.Tts -> ttsCache.changeInstallation(entry.id, change)
        }

    private fun sttEntry(lang: String): GeneratedOfflineModelEntry? =
        GeneratedVoiceModelCatalog.packFor(lang).firstOrNull { it.kind == GeneratedModelKind.Stt }

    private fun ttsEntry(lang: String, modelId: String? = null): GeneratedOfflineModelEntry? =
        modelId
            ?.let(GeneratedVoiceModelCatalog::byId)
            ?.takeIf { it.kind == GeneratedModelKind.Tts }
            ?: GeneratedVoiceModelCatalog.packFor(lang).firstOrNull { it.kind == GeneratedModelKind.Tts }

    /** The STT model for [lang] is downloaded and on disk. */
    fun sttReady(lang: String): Boolean = sttEntry(lang)?.let { VoiceModelDownloader.isReady(it) } == true

    /** The TTS model for [lang] is downloaded and on disk. */
    fun ttsReady(lang: String, modelId: String? = null): Boolean =
        ttsEntry(lang, modelId)?.let { VoiceModelDownloader.isReady(it) } == true

    /** Record one live utterance with the selected offline model; null means no speech was decoded. */
    suspend fun transcribe(lang: String, modelId: String? = null): String? {
        val entry = modelId?.let(GeneratedVoiceModelCatalog::byId)?.takeIf { it.kind == GeneratedModelKind.Stt }
            ?: sttEntry(lang)?.takeIf { modelId == null }
            ?: throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.ModelMissing, "selected offline speech model is unavailable"))
        if (entry.languages.none { it.equals(lang, ignoreCase = true) }) {
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.Unsupported, "selected offline model does not support the language"))
        }
        return acquireStt(entry).use { it.model.transcribeOnce() }
    }

    suspend fun transcribePcm(lang: String, modelId: String, pcm: ByteArray, sampleRate: Int): String? {
        val entry = GeneratedVoiceModelCatalog.byId(modelId)?.takeIf { it.kind == GeneratedModelKind.Stt && lang in it.languages }
            ?: throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.ModelMissing, "Selected offline recognition model is unavailable."))
        return acquireStt(entry).use { it.model.transcribePcm(pcm, sampleRate) }
    }

    fun openRealtimeSession(
        lang: String,
        modelId: String? = null,
        callbacks: RealtimeSpeechCallbacks,
    ): RealtimeSpeechSession {
        val entry = modelId?.let(GeneratedVoiceModelCatalog::byId)?.takeIf { it.kind == GeneratedModelKind.Stt }
            ?: sttEntry(lang)?.takeIf { modelId == null }
            ?: throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.ModelMissing, "No offline speech model matches $lang"))
        if (entry.languages.none { it.equals(lang, ignoreCase = true) }) {
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.Unsupported, "offline speech model does not match $lang"))
        }
        val lease = acquireStt(entry)
        return try {
            lease.model.openRealtimeSession(callbacks, lease::close)
        } catch (error: Throwable) {
            lease.close()
            throw error
        }
    }

    suspend fun renderToPcm(
        language: String,
        modelId: String? = null,
        voiceId: String? = null,
        text: String,
        speed: Float = 1.0f,
        maxPcmBytes: Int,
    ): Pair<ByteArray, Int>? {
        val entry = ttsEntry(language, modelId)
            ?: throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.ModelMissing, "selected offline speech model is unavailable"))
        val sid = entry.voices.indexOfFirst { it.id == voiceId }.coerceAtLeast(0)
        return acquire(entry, ttsCache) { SherpaTts.load(entry, VoiceModelDownloader.modelDir(entry.id)) }.use {
            it.model.renderToPcm(text, sid = sid, speed = speed, maxPcmBytes = maxPcmBytes)
        }
    }

    private fun acquireStt(entry: GeneratedOfflineModelEntry) = acquire(entry, sttCache) {
        SherpaStt.load(entry, VoiceModelDownloader.modelDir(entry.id))
    }

    private fun <T : Any> acquire(entry: GeneratedOfflineModelEntry, cache: OfflineModelCache<T>, load: () -> T): OfflineModelCache.Lease<T> {
        val lease = try {
            cache.acquire(entry.id, entry.approxSizeBytes, { VoiceModelDownloader.isReady(entry) }, load)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.NativeFailure, error.message ?: "offline speech model could not be loaded"))
        }
        return lease ?: throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.ModelMissing, "selected offline speech model is not installed"))
    }
}
