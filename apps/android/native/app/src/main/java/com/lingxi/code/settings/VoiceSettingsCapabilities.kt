package com.lingxi.code.settings

import com.lingxi.code.voice.offline.localizedDisplayName
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.TextToSpeech.Engine
import android.speech.tts.Voice as AndroidTtsVoice
import androidx.core.content.ContextCompat
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.model.canonicalSessionId
import com.lingxi.code.voice.audio.AndroidAudioSessionContext
import com.lingxi.code.voice.audio.AudioOwnerKey
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioOfflineModelAvailability
import com.lingxi.code.voice.audio.AudioProviderKind
import com.lingxi.code.voice.audio.AudioReadiness
import com.lingxi.code.voice.audio.AudioRouteRequest
import com.lingxi.code.voice.audio.AudioRouteResolution
import com.lingxi.code.voice.audio.AudioRouteStatus
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.AudioVoiceSelection
import com.lingxi.code.voice.audio.ProviderAudioCapability
import com.lingxi.code.voice.audio.AudioProviderCapability
import com.lingxi.code.voice.audio.AudioProviderContext
import com.lingxi.code.voice.audio.ProviderAudioProfileOption
import com.lingxi.code.voice.audio.AndroidAudioServiceCore
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.voice.audio.resolveAudioLanguage
import com.lingxi.code.voice.audio.resolveAudioRoute
import com.lingxi.code.voice.offline.GeneratedModelKind
import com.lingxi.code.voice.offline.ModelState
import com.lingxi.code.voice.offline.GeneratedVoiceModelCatalog
import com.lingxi.code.voice.offline.VoiceModelDownloader
import com.lingxi.code.voice.offline.aggregatePackState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.CompletableDeferred
import java.util.Locale

enum class VoicePermissionStatus { Granted, Denied, Unknown }
enum class VoiceOptionSource { System, Sherpa, Provider }

enum class VoiceBlockingIssue {
    MicrophonePermissionRequired,
    OfflineLanguageUnsupported,
    OfflineRecognitionModelRequired,
    AutomaticRecognizerUnavailable,
    RequestedVoiceUnavailable,
    PlaybackVoiceUnavailable,
}

data class VoiceOption(
    /** Stable key for settings selection. */
    val id: String,
    val label: String,
    val languageTag: String,
    val source: VoiceOptionSource,
    val familyId: String,
    val details: String? = null,
    val isDefault: Boolean = false,
    val networkRequired: Boolean = false,
    val missingData: Boolean = false,
    val selection: AudioVoiceSelection? = null,
)

data class VoiceModelPackStatus(
    val language: String,
    val title: String,
    val subtitle: String,
    val state: ModelState,
    val recognitionReady: Boolean,
    val speechReady: Boolean,
)

data class VoiceCapabilitySnapshot(
    val providerRecognition: ProviderAudioCapability? = null,
    val providerSpeech: ProviderAudioCapability? = null,
    val providerRealtime: ProviderAudioCapability? = null,
    val providerRecognitionProfiles: List<ProviderAudioProfileOption> = emptyList(),
    val providerSpeechProfiles: List<ProviderAudioProfileOption> = emptyList(),
    val providerRealtimeProfiles: List<ProviderAudioProfileOption> = emptyList(),
    val realtimeConversationSupported: Boolean = false,
    val realtimeConversationReason: String = "Realtime Agent conversation is unavailable on this device.",
    val fullDuplex: Boolean = false,
    val acousticEchoCancellation: Boolean = false,
    val microphonePermission: VoicePermissionStatus = VoicePermissionStatus.Unknown,
    val platformRecognizerAvailable: Boolean = false,
    val requestedRecognitionBackend: String = AudioSource.AUTOMATIC.value,
    val effectiveRecognitionBackend: String = "unavailable",
    val effectiveLanguage: String = "auto",
    val voiceOptions: List<VoiceOption> = emptyList(),
    val requestedVoice: VoiceOption? = null,
    val effectiveVoice: VoiceOption? = null,
    val modelPackStates: List<VoiceModelPackStatus> = emptyList(),
    val blockingIssues: List<VoiceBlockingIssue> = emptyList(),
    val fallbackReason: String? = null,
    val recognitionSupported: Boolean = true,
    val speechSupported: Boolean = true,
    val recognitionReadiness: AudioReadiness = AudioReadiness.UNAVAILABLE,
    val speechReadiness: AudioReadiness = AudioReadiness.UNAVAILABLE,
    val recognitionReason: String? = null,
    val speechReason: String? = null,
    val recognitionRoute: AudioRouteResolution? = null,
    val speechRoute: AudioRouteResolution? = null,
    internal val voiceSession: VoiceProbeSession? = null,
) {
    val systemVoiceOptions: List<VoiceOption>
        get() = voiceOptions.filter { it.source == VoiceOptionSource.System }

    val offlineVoiceOptions: List<VoiceOption>
        get() = voiceOptions.filter { it.source == VoiceOptionSource.Sherpa }
}

data class VoicePlatformSnapshot(
    val localeTag: String,
    val microphonePermission: VoicePermissionStatus,
    val platformRecognizerAvailable: Boolean,
    val systemVoices: List<VoiceOption>,
    val defaultSystemVoiceId: String,
    val modelStates: Map<String, ModelState>,
)

object VoiceSettingsCapabilityResolver {
    private fun ProviderAudioCapability.asRoute(kind: AudioProviderKind) = AudioProviderCapability(
        profileId.orEmpty(), providerId.orEmpty(), kind, supported, if (accountIssue == null) readiness else "unavailable", modelId, modelIds,
    )

    fun resolve(
        preferences: AudioConfigurationV4, platform: VoicePlatformSnapshot,
        input: ProviderAudioCapability? = null, output: ProviderAudioCapability? = null,
    ): VoiceCapabilitySnapshot {
        val language = resolveAudioLanguage(preferences.language, platform.localeTag)
        val offlineModels = GeneratedVoiceModelCatalog.all.map { model ->
            AudioOfflineModelAvailability(
                id = model.id,
                kind = when (model.kind) {
                    GeneratedModelKind.Stt -> AudioProviderKind.RECOGNITION
                    GeneratedModelKind.Tts -> AudioProviderKind.SPEECH
                },
                languages = model.languages.toList(),
                installed = platform.modelStates[model.id] is ModelState.Ready,
                voiceIds = model.voices.map { it.id }.takeIf { it.isNotEmpty() },
            )
        }
        val systemReadiness = if (platform.platformRecognizerAvailable) {
            AudioReadiness.AVAILABLE
        } else {
            AudioReadiness.UNAVAILABLE
        }
        val systemTtsAvailable = platform.systemVoices.isNotEmpty()
        val speechSystemReadiness = if (systemTtsAvailable) AudioReadiness.AVAILABLE else AudioReadiness.UNAVAILABLE
        val recognitionRoute = resolveAudioRoute(
            AudioRouteRequest(
                kind = AudioProviderKind.RECOGNITION,
                sessionContext = input?.profileId?.let(::AudioProviderContext),
                providerCapabilities = listOfNotNull(input?.asRoute(AudioProviderKind.RECOGNITION)),
                preference = preferences.recognition,
                language = language,
                systemStatus = systemReadiness,
                offlineModels = offlineModels,
            ),
        )
        val speechRoute = resolveAudioRoute(
            AudioRouteRequest(
                kind = AudioProviderKind.SPEECH,
                sessionContext = output?.profileId?.let(::AudioProviderContext),
                providerCapabilities = listOfNotNull(output?.asRoute(AudioProviderKind.SPEECH)),
                preference = preferences.speech,
                language = language,
                systemStatus = speechSystemReadiness,
                offlineModels = offlineModels,
                systemVoiceIds = platform.systemVoices.mapNotNull { it.selection?.id },
            ),
        )

        val voices = platform.systemVoices + GeneratedVoiceModelCatalog.all
            .filter { it.kind == GeneratedModelKind.Tts }
            .flatMap { model ->
                model.voices.map { voice ->
                    VoiceOption(
                        id = AudioVoiceSelection(AudioSource.OFFLINE, voice.id, model.id).settingsKey(),
                        label = voice.displayName,
                        languageTag = canonicalVoiceLanguage(voice.language),
                        source = VoiceOptionSource.Sherpa,
                        familyId = model.id,
                        details = model.localizedDisplayName(if (languageBase(language) == "zh") "zh" else "en"),
                        selection = AudioVoiceSelection(AudioSource.OFFLINE, voice.id, model.id),
                    )
                }
            }
        val requestedVoice = preferences.speech.voice?.let { requested ->
            voices.firstOrNull { it.selection == requested } ?: unresolvedVoiceOption(requested, language)
        }
        val effectiveVoice = speechRoute.effective?.let { route ->
            if (route.source == AudioSource.SYSTEM) {
                val selectedId = route.voiceId ?: platform.defaultSystemVoiceId
                platform.systemVoices.firstOrNull { it.selection?.id == selectedId }
                    ?: platform.systemVoices.firstOrNull { it.isDefault }
            } else if (route.source == AudioSource.OFFLINE) {
                voices.firstOrNull {
                    it.selection?.source == AudioSource.OFFLINE &&
                        it.selection.modelId == route.modelId &&
                        (route.voiceId == null || it.selection.id == route.voiceId)
                }
            } else null
        }

        val matchingLanguage = languageBase(language)
        val modelPacks = GeneratedVoiceModelCatalog.packs.map { pack ->
            val packModels = pack.models
            val recognitionModels = packModels.filter { it.kind == GeneratedModelKind.Stt }
            val speechModels = packModels.filter { it.kind == GeneratedModelKind.Tts }
            VoiceModelPackStatus(
                language = pack.language,
                title = pack.title,
                subtitle = pack.subtitle,
                state = aggregatePackState(platform.modelStates, pack),
                recognitionReady = recognitionModels.isNotEmpty() && recognitionModels.all { platform.modelStates[it.id] is ModelState.Ready },
                speechReady = speechModels.isNotEmpty() && speechModels.all { platform.modelStates[it.id] is ModelState.Ready },
            )
        }
        val blockingIssues = buildList {
            if (platform.microphonePermission != VoicePermissionStatus.Granted) {
                add(VoiceBlockingIssue.MicrophonePermissionRequired)
            }
            when (recognitionRoute.reason) {
                "noCompatibleOfflineModel", "offlineModelUnsupportedLanguage" -> add(VoiceBlockingIssue.OfflineLanguageUnsupported)
                "offlineModelNotInstalled", "offlineModelUnknown" -> add(VoiceBlockingIssue.OfflineRecognitionModelRequired)
                "systemUnavailable" -> add(VoiceBlockingIssue.AutomaticRecognizerUnavailable)
            }
            if (preferences.speech.voice != null && speechRoute.effective == null) {
                add(VoiceBlockingIssue.RequestedVoiceUnavailable)
            }
            if (speechRoute.effective == null) add(VoiceBlockingIssue.PlaybackVoiceUnavailable)
        }
        val recognitionReadiness = when (recognitionRoute.status) {
            AudioRouteStatus.UNAVAILABLE, AudioRouteStatus.INVALID_REQUEST -> AudioReadiness.UNAVAILABLE
            AudioRouteStatus.PERMISSION_REQUIRED -> AudioReadiness.PERMISSION_REQUIRED
            AudioRouteStatus.READY -> if (platform.microphonePermission == VoicePermissionStatus.Granted) {
                AudioReadiness.AVAILABLE
            } else AudioReadiness.PERMISSION_REQUIRED
        }
        val speechReadiness = when (speechRoute.status) {
            AudioRouteStatus.READY -> AudioReadiness.AVAILABLE
            AudioRouteStatus.PERMISSION_REQUIRED -> AudioReadiness.PERMISSION_REQUIRED
            AudioRouteStatus.UNAVAILABLE, AudioRouteStatus.INVALID_REQUEST -> AudioReadiness.UNAVAILABLE
        }
        val recognizerBackend = recognitionRoute.effective?.source?.value ?: "unavailable"
        return VoiceCapabilitySnapshot(
            microphonePermission = platform.microphonePermission,
            platformRecognizerAvailable = platform.platformRecognizerAvailable,
            requestedRecognitionBackend = preferences.recognition.source.value,
            effectiveRecognitionBackend = recognizerBackend,
            effectiveLanguage = language,
            voiceOptions = voices,
            requestedVoice = requestedVoice,
            effectiveVoice = effectiveVoice,
            modelPackStates = modelPacks,
            blockingIssues = blockingIssues,
            fallbackReason = recognitionRoute.fallbackReason ?: speechRoute.fallbackReason,
            recognitionSupported = true,
            speechSupported = true,
            recognitionReadiness = recognitionReadiness,
            speechReadiness = speechReadiness,
            recognitionReason = recognitionRoute.reason,
            speechReason = speechRoute.reason,
            recognitionRoute = recognitionRoute,
            speechRoute = speechRoute,
        )
    }
}

/** Each surface owns its current selection. A late child can only update its old state cell. */
@Composable
internal fun rememberVoiceCapability(
    context: Context,
    state: SettingsUiState,
    accounts: ProviderAccountsState,
    engine: Any?,
    sessionId: String?,
    modelId: String?,
    resume: Any,
    refresh: Int = 0,
    catalogRequested: Boolean = false,
    publishToService: Boolean = false,
): VoiceCapabilitySnapshot {
    val preferences = state.voice
    val service = remember(context) { AndroidAudioServiceProvider.get(context) }
    val epoch by service.providerPreviewEpoch.collectAsStateWithLifecycle()
    val ownerKey = remember(engine, sessionId, modelId, accounts.storeScope, accounts.bindingGeneration,
        accounts.lastSelectedAccountId, accounts.lastSelectedModel, accounts.allAccountsUnavailable) { Any() }
    val scope = remember(ownerKey, state.llmProviders, accounts, epoch, state.voiceRevision) { Any() }
    // A health update for the same owner can project a known block before re-reading the session.
    var session by remember(ownerKey) { mutableStateOf<VoiceProbeSession?>(null) }
    LaunchedEffect(scope, resume, refresh) {
        val current = try {
            AndroidAudioSessionContext.snapshot(AudioOwnerKey.ui("audio-settings"))?.value?.let { actual ->
                VoiceProbeSession(actual.getString("sessionId"), actual.getString("profileId"), actual.getString("accountScope"))
                    .takeIf { sessionId.isNullOrBlank() || canonicalSessionId(it.id) == canonicalSessionId(sessionId) }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        currentCoroutineContext().ensureActive()
        session = current
    }

    @Composable
    fun selected(kind: String): ProviderAudioCapability? {
        val input = remember(preferences, kind) { preferences.voiceProbeInput(kind) } ?: return null
        val route = when (kind) {
            "recognition" -> input.recognition.cloud
            "speech" -> input.speech.cloud
            else -> input.conversation.cloud
        }
        val owner = session.takeIf { route.binding == "follow_session" }
        val selection = remember(scope, kind, input, owner) { VoiceProviderSelection(kind, input, accounts, owner) }
        if (selection.profileId.isNullOrBlank()) return null
        var observedAt by remember(selection, scope) { mutableStateOf(System.currentTimeMillis()) }
        LaunchedEffect(selection, scope, observedAt) {
            val deadline = selection.nextDeadline(observedAt) ?: return@LaunchedEffect
            delay((deadline - System.currentTimeMillis()).coerceAtLeast(0))
            observedAt = maxOf(deadline, System.currentTimeMillis())
        }
        var result by remember(selection, scope, observedAt) { mutableStateOf(selection.pending(observedAt)) }
        LaunchedEffect(selection, scope, observedAt, resume, refresh) {
            val probe = AndroidAudioServiceProvider.probeProvider(context, input, kind)
            currentCoroutineContext().ensureActive()
            result = selection.pending(System.currentTimeMillis()) ?: probe.takeIf(selection::accepts)
        }
        return result
    }

    val input = selected("recognition")
    val output = selected("speech")
    val realtime = selected("realtime")
    if (publishToService) {
        val preview = remember(service, scope, session, preferences, state.voiceRevision) {
            AndroidAudioServiceCore.ProviderPreview(epoch, VersionedAudioConfiguration(preferences, state.voiceRevision))
        }
        DisposableEffect(service, preview) {
            service.beginProviderPreview(preview)
            onDispose { service.endProviderPreview(preview) }
        }
        SideEffect { service.publishProviderPreview(preview, input, output) }
    }

    val models by VoiceModelDownloader.states.collectAsStateWithLifecycle()
    var tts by remember(context) { mutableStateOf(emptyList<VoiceOption>() to "default") }
    LaunchedEffect(context, resume) { tts = readSystemTtsSnapshot(context) }
    val platform = remember(context, resume, tts, models) {
        VoicePlatformSnapshot(currentLocaleTag(context), microphonePermissionStatus(context),
            SpeechRecognizer.isRecognitionAvailable(context), tts.first, tts.second, models)
    }
    val local = remember(preferences, platform, input, output) {
        VoiceSettingsCapabilityResolver.resolve(preferences, platform, input, output)
    }

    val identities = remember(accounts.accounts) { accounts.voiceCatalogAccounts() }
    val catalog = remember(state.llmProviders, engine, accounts.storeScope, accounts.configRevision, identities) {
        VoiceProfileCatalog(state.llmProviders.map { ProviderSettingsRepository.profileNameFor(it) to it.name }.distinctBy { it.first })
    }
    @Composable
    fun profiles(kind: String, expanded: Boolean): List<ProviderAudioProfileOption> {
        if (!catalogRequested) return emptyList()
        var options by remember(catalog, kind) { mutableStateOf(emptyList<ProviderAudioProfileOption>()) }
        LaunchedEffect(catalog, kind, expanded) {
            options = catalog.options(kind, expanded) { cloud ->
                val config = AudioConfigurationV4()
                val request = when (kind) {
                    "recognition" -> config.copy(recognition = config.recognition.copy(cloud = cloud))
                    "speech" -> config.copy(speech = config.speech.copy(cloud = cloud))
                    else -> config.copy(conversation = config.conversation.copy(cloud = cloud))
                }
                AndroidAudioServiceProvider.probeProvider(context, request, kind)
            }
        }
        return options
    }
    val recognitionProfiles = profiles("recognition", preferences.recognition.source == AudioSource.PROVIDER)
    val speechProfiles = profiles("speech", preferences.speech.source == AudioSource.PROVIDER)
    val realtimeProfiles = profiles("realtime", preferences.conversation.mode == "realtime")
    return remember(local, preferences, session, input, output, realtime, recognitionProfiles, speechProfiles, realtimeProfiles) {
        val providerVoices = output?.voices.orEmpty().filter { it.selection.modelId == output?.modelId }.map {
            VoiceOption(it.selection.settingsKey(), it.label, local.effectiveLanguage, VoiceOptionSource.Provider,
                it.selection.profileId.orEmpty(), selection = it.selection)
        }
        local.copy(
            voiceOptions = local.voiceOptions + providerVoices,
            requestedVoice = if (preferences.speech.source == AudioSource.PROVIDER) preferences.speech.voice?.let { requested ->
                providerVoices.firstOrNull { it.selection == requested } ?: unresolvedVoiceOption(requested, local.effectiveLanguage)
            } else local.requestedVoice,
            effectiveVoice = if (preferences.speech.source == AudioSource.PROVIDER && output?.available == true) {
                providerVoices.firstOrNull { it.selection == preferences.speech.voice }
            } else local.effectiveVoice,
            voiceSession = session, providerRecognition = input, providerSpeech = output,
            providerRealtime = realtime,
            realtimeConversationSupported = realtime?.supported == true || realtimeProfiles.isNotEmpty(),
            realtimeConversationReason = realtime?.accountIssue?.message ?: realtime?.reason ?: if (realtime?.available == true) "Ready" else "Configure this session's realtime provider in audio settings.",
            providerRecognitionProfiles = recognitionProfiles, providerSpeechProfiles = speechProfiles,
            providerRealtimeProfiles = realtimeProfiles,
            recognitionSupported = if (preferences.recognition.source == AudioSource.PROVIDER) input?.supported == true else local.recognitionSupported,
            speechSupported = if (preferences.speech.source == AudioSource.PROVIDER) output?.supported == true else local.speechSupported,
            effectiveRecognitionBackend = if (preferences.recognition.source == AudioSource.PROVIDER) input?.providerId ?: "unavailable" else local.effectiveRecognitionBackend,
            recognitionReason = if (preferences.recognition.source == AudioSource.PROVIDER) input?.accountIssue?.message ?: input?.reason else local.recognitionReason,
            speechReason = if (preferences.speech.source == AudioSource.PROVIDER) output?.accountIssue?.message ?: output?.reason else local.speechReason,
        )
    }
}

private suspend fun readSystemTtsSnapshot(context: Context): Pair<List<VoiceOption>, String> {
    val tts = awaitTts(context)
    return try {
        val defaultVoiceName = tts.defaultVoice?.name
        val voices = tts.voices.orEmpty().map { voice ->
            val features = voice.features.orEmpty()
            val selection = AudioVoiceSelection(AudioSource.SYSTEM, voice.name)
            VoiceOption(
                id = selection.settingsKey(),
                label = voice.name,
                languageTag = voice.locale?.toLanguageTag().orEmpty().ifBlank { currentLocaleTag(context) },
                source = VoiceOptionSource.System,
                familyId = "system",
                details = systemVoiceDetails(voice, features),
                isDefault = voice.name == defaultVoiceName,
                networkRequired = voice.isNetworkConnectionRequired,
                missingData = features.contains(Engine.KEY_FEATURE_NOT_INSTALLED),
                selection = selection,
            )
        }.sortedBy { it.label.lowercase(Locale.US) }
        voices to (defaultVoiceName ?: "default")
    } finally {
        runCatching { tts.shutdown() }
    }
}

private fun systemVoiceDetails(voice: AndroidTtsVoice, features: Set<String>): String? = buildList {
    if (voice.isNetworkConnectionRequired) add("network")
    if (features.contains(Engine.KEY_FEATURE_NOT_INSTALLED)) add("missing data")
    voice.locale?.toLanguageTag()?.takeIf(String::isNotBlank)?.let(::add)
}.joinToString(" · ").ifBlank { null }

private suspend fun awaitTts(context: Context): TextToSpeech {
    val initialized = CompletableDeferred<Unit>()
    // Some Android engines report an initialization failure from the constructor.
    val tts = TextToSpeech(context.applicationContext) { initialized.complete(Unit) }
    return try {
        initialized.await()
        tts
    } catch (cancelled: CancellationException) {
        runCatching { tts.shutdown() }
        throw cancelled
    }
}

private fun microphonePermissionStatus(context: Context): VoicePermissionStatus = when {
    ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED ->
        VoicePermissionStatus.Granted
    // A negative permission check alone cannot distinguish a first launch from a denial.
    Build.VERSION.SDK_INT >= 23 && context.getSharedPreferences("voice_permission", Context.MODE_PRIVATE)
        .getBoolean("requested", false) -> VoicePermissionStatus.Denied
    else -> VoicePermissionStatus.Unknown
}

private fun currentLocaleTag(context: Context): String =
    context.resources.configuration.locales[0]?.toLanguageTag()
        ?: Locale.getDefault().toLanguageTag()

private fun canonicalVoiceLanguage(raw: String): String = when (raw.lowercase(Locale.US)) {
    "zh" -> "zh-CN"
    "en" -> "en-US"
    else -> raw
}

private fun unresolvedVoiceOption(selection: AudioVoiceSelection, language: String): VoiceOption =
    VoiceOption(
        id = selection.settingsKey(),
        label = selection.id,
        languageTag = language,
        source = when (selection.source) { AudioSource.OFFLINE -> VoiceOptionSource.Sherpa; AudioSource.PROVIDER -> VoiceOptionSource.Provider; else -> VoiceOptionSource.System },
        familyId = selection.modelId ?: "system",
        details = "requested selection is unavailable",
        selection = selection,
    )

fun AudioVoiceSelection.settingsKey(): String = when (source) {
    AudioSource.SYSTEM -> "system:$id"
    AudioSource.OFFLINE -> "offline:${modelId.orEmpty()}:$id"
    AudioSource.PROVIDER -> "provider:${profileId.orEmpty()}:${modelId.orEmpty()}:$id"
    else -> "${source.value}:$id"
}

internal fun languageBase(tag: String): String = tag.substringBefore('-').lowercase(Locale.US)

internal fun voiceLanguageMatches(languageTag: String, targetBase: String): Boolean =
    languageBase(languageTag.ifBlank { targetBase }) == targetBase
