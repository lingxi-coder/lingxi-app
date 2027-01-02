package com.lingxi.code.bots

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.project.BotVoice
import com.lingxi.code.settings.ProviderSettingsRepository
import com.lingxi.code.settings.RadioOption
import com.lingxi.code.settings.SettingsStore
import com.lingxi.code.settings.VoiceProviderSelection
import com.lingxi.code.settings.readSystemTtsSnapshot
import com.lingxi.code.settings.voiceAccountOptions
import com.lingxi.code.settings.voiceProbeInput
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.voice.audio.AudioAccountIssue
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.ProviderAudioCapability
import com.lingxi.code.voice.audio.ProviderAudioProfileOption
import com.lingxi.code.voice.offline.GeneratedModelKind
import com.lingxi.code.voice.offline.GeneratedVoiceModelCatalog
import com.lingxi.code.voice.offline.ModelState
import com.lingxi.code.voice.offline.VoiceModelDownloader
import com.lingxi.code.voice.offline.localizedDisplayName
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import java.util.Locale

internal val LocalBotVoiceSettings = staticCompositionLocalOf<SettingsStore?> { null }

/** The draft contains references only. Changing a parent selection invalidates its dependents. */
internal fun BotVoice.selectProfile(id: String) =
    if (profile == id) this else copy(profile = id, model = "", voice = "")

internal fun BotVoice.selectModel(id: String) =
    if (model == id) this else copy(model = id, voice = "")

internal data class BotVoiceCatalog(
    val profiles: List<RadioOption> = emptyList(),
    val models: List<RadioOption> = emptyList(),
    val voices: List<RadioOption> = emptyList(),
    val effectiveModel: String = "",
    val loading: Boolean = false,
    val unavailable: Boolean = false,
    val cloud: Boolean = false,
    val issue: AudioAccountIssue? = null,
) {
    // A named provider voice belongs to a model, even if the picker previously said "default".
    fun select(voice: BotVoice, id: String): BotVoice = when {
        id.isEmpty() -> voice.copy(voice = "")
        unavailable || loading || voices.none { it.value == id } -> voice
        else -> voice.copy(voice = id, model = voice.model.ifEmpty { effectiveModel })
    }

    fun missing(voice: BotVoice) = unavailable ||
        (voice.model.isNotEmpty() && models.none { it.value == voice.model }) ||
        (voice.voice.isNotEmpty() && (voices.none { it.value == voice.voice } || voice.model != effectiveModel))

    companion object {
        fun provider(voice: BotVoice, profiles: List<RadioOption>, result: ProviderAudioCapability?): BotVoiceCatalog {
            val empty = BotVoiceCatalog(profiles, cloud = true, unavailable = true)
            if (result == null || result.profileId != voice.profile || profiles.none { it.value == voice.profile }) return empty
            val model = result.modelId.orEmpty()
            val models = result.modelIds.filterNotNull().filter(String::isNotBlank).distinct().map { RadioOption(it, it) }
            if (!result.available || (voice.model.isNotEmpty() && model != voice.model) || result.modelId !in result.modelIds)
                return empty.copy(models = models, issue = result.accountIssue)
            val voices = result.voices.filter {
                it.selection.source == AudioSource.PROVIDER && it.selection.profileId == voice.profile &&
                    it.selection.modelId == result.modelId
            }.distinctBy { it.selection.id }.map { RadioOption(it.selection.id, it.label) }
            return BotVoiceCatalog(profiles, models, voices, model, cloud = true)
        }
    }
}

@Composable
internal fun rememberBotVoiceCatalog(voice: BotVoice, refresh: Int): BotVoiceCatalog {
    val context = LocalContext.current.applicationContext
    val settings = LocalBotVoiceSettings.current ?: return BotVoiceCatalog()
    val state by settings.state.collectAsStateWithLifecycle()
    return when (voice.source) {
        "system" -> key(context, refresh) {
            val result by produceState(BotVoiceCatalog(loading = true)) {
                val options = try {
                    withTimeoutOrNull(5_000) { readSystemTtsSnapshot(context).first }
                } catch (cancel: CancellationException) { throw cancel } catch (_: Exception) { null }
                val voices = options.orEmpty().filterNot { it.missingData }.mapNotNull {
                    val id = it.selection?.id ?: return@mapNotNull null
                    RadioOption(id, it.label, it.languageTag)
                }.distinctBy { it.value }
                value = BotVoiceCatalog(voices = voices, unavailable = options == null)
            }
            result
        }
        "offline" -> {
            val states by VoiceModelDownloader.states.collectAsStateWithLifecycle()
            remember(states, voice.model) {
                val ready = GeneratedVoiceModelCatalog.all.filter {
                    it.kind == GeneratedModelKind.Tts && states[it.id] == ModelState.Ready
                }
                val selected = ready.firstOrNull { it.id == voice.model }
                BotVoiceCatalog(
                    models = ready.map { RadioOption(it.id, it.localizedDisplayName(Locale.getDefault().language)) },
                    voices = selected?.voices.orEmpty().map { RadioOption(it.id, it.displayName, it.language) },
                    effectiveModel = voice.model, unavailable = ready.isEmpty(),
                )
            }
        }
        "provider" -> {
            val accounts by settings.providerAccounts.state.collectAsStateWithLifecycle()
            val choices = remember(state.llmProviders, accounts.accounts) {
                val profiles = state.llmProviders.filter { it.enabled }.flatMap { p ->
                    val id = ProviderSettingsRepository.profileNameFor(p)
                    if (p.connections.size < 2) listOf(ProviderAudioProfileOption(id, p.name))
                    else p.connections.map { ProviderAudioProfileOption("$id:${it.id}", "${p.name} · ${it.id}") }
                }.distinctBy { it.profileId }
                profiles.map { RadioOption(it.profileId, it.label) } + voiceAccountOptions(profiles, accounts.accounts)
            }
            if (choices.none { it.value == voice.profile } || !voice.valid()) {
                BotVoiceCatalog(choices, cloud = true, unavailable = voice.profile.isNotEmpty())
            } else {
                val input = voice.copy(voice = "").resolved(state.voice).voiceProbeInput("speech")!!
                // Do not publish a Bot draft as a global audio preview, or reuse another account's response.
                key(input, accounts, choices, state.llmProviders, refresh) {
                    val catalog by produceState(BotVoiceCatalog(choices, cloud = true, loading = true)) {
                        delay(220) // Coalesce edits to a manually entered model ID.
                        val probe = AndroidAudioServiceProvider.probeProvider(context, input, "speech")
                        val current = VoiceProviderSelection("speech", input, accounts, null).resolved(probe, System.currentTimeMillis())
                        value = BotVoiceCatalog.provider(voice, choices, current)
                    }
                    catalog
                }
            }
        }
        else -> BotVoiceCatalog(cloud = state.voice.speech.source == AudioSource.PROVIDER)
    }
}
