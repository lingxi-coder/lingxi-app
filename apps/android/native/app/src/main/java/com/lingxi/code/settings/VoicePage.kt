package com.lingxi.code.settings

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.text.format.Formatter
import android.icu.text.MeasureFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Remove
import androidx.compose.material3.*
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.launch
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.LXToggle
import com.lingxi.code.conversation.NativeReplyTarget
import com.lingxi.code.voice.VoiceInputLimit
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.voice.audio.AudioCloudBinding
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioReadiness
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.AudioRouteResolution
import com.lingxi.code.voice.audio.ProviderAudioCapability
import com.lingxi.code.voice.audio.ProviderAudioProfileOption
import com.lingxi.code.voice.audio.AudioAccountIssue
import com.lingxi.code.voice.audio.resolveAudioLanguage
import com.lingxi.code.voice.offline.GeneratedModelKind
import com.lingxi.code.voice.offline.GeneratedOfflineModelEntry
import com.lingxi.code.voice.offline.GeneratedVoiceModelCatalog
import com.lingxi.code.voice.offline.ModelState
import com.lingxi.code.voice.offline.VoiceModelDownloader
import com.lingxi.code.voice.offline.localizedDisplayName
import java.util.Locale

/**
 * Voice settings, in the same order as the desktop page: input, output (with the
 * voice, speed and auto-play that used to be a separate "playback" block),
 * offline models managed one by one, and a collapsed "advanced & permissions"
 * block. Shared by chat and Direct-build Computer Use: changes are persisted by
 * [SettingsStore] and read by the audio host at call time.
 *
 * @param voice the live device-local v4 audio config.
 * @param onChange writes a mutated config back into the store.
 */
@Composable
fun VoicePage(
    voice: AudioConfigurationV4,
    capability: VoiceCapabilitySnapshot,
    accounts: List<ProviderAccountRow> = emptyList(),
    revision: Long = 0,
    saving: Boolean = false,
    saveError: String? = null,
    onProviderSettings: () -> Unit = {},
    onChange: ((AudioConfigurationV4) -> AudioConfigurationV4) -> Unit,
) {
    val t = LingXiTheme.palette
    val context = LocalContext.current
    val modelStates by VoiceModelDownloader.states.collectAsState()
    val locale = androidx.compose.ui.platform.LocalConfiguration.current.locales[0]
    val modelLanguage = locale.language
    val allClearLabel = stringResource(R.string.settings_voice_all_clear)
    val permissionLabel = stringResource(R.string.voice_issue_need_mic_permission)
    val issues = capability.blockingIssues.joinToString(" · ") { issue ->
        context.getString(when (issue) {
            VoiceBlockingIssue.MicrophonePermissionRequired -> R.string.voice_issue_need_mic_permission
            VoiceBlockingIssue.OfflineLanguageUnsupported -> R.string.settings_voice_issue_offline_language_unsupported
            VoiceBlockingIssue.OfflineRecognitionModelRequired -> R.string.settings_voice_issue_offline_pack_required
            VoiceBlockingIssue.AutomaticRecognizerUnavailable -> R.string.voice_recognizer_unavailable_retry
            VoiceBlockingIssue.RequestedVoiceUnavailable -> R.string.voice_issue_voice_not_available
            VoiceBlockingIssue.PlaybackVoiceUnavailable -> R.string.voice_no_playback_voice_available
        })
    }
    val catalogDefaultLabel = stringResource(R.string.audio_catalog_default)
    val appSettingsIntent = remember(context) {
        Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", context.packageName, null),
        )
    }
    val trial = rememberAudioTrial(voice, revision, capability)
    Column(Modifier.fillMaxWidth()) {
        // MARK: Input
        VoiceSection(stringResource(R.string.audio_settings_input), LXIconName.Mic) {
            VoiceChoiceRow(
                label = stringResource(R.string.settings_language_title),
                options = listOf(
                    RadioOption("auto", stringResource(R.string.onboarding_voice_language_system) + " · " +
                        resolveAudioLanguage("auto", locale.toLanguageTag())),
                    RadioOption("zh-CN", stringResource(R.string.common_lang_zh_hans)),
                    RadioOption("zh-TW", Locale.TAIWAN.getDisplayName(locale)),
                    RadioOption("en-US", stringResource(R.string.onboarding_voice_language_en)),
                    RadioOption("ja-JP", stringResource(R.string.onboarding_voice_language_ja)),
                    RadioOption("ko-KR", Locale.KOREA.getDisplayName(locale)),
                ) + if (voice.language !in listOf("auto", "zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR")) {
                    listOf(RadioOption(voice.language, voice.language))
                } else {
                    emptyList()
                },
                selected = voice.language,
                detail = if (voice.language == "auto") stringResource(R.string.audio_language_hint) else null,
                onSelect = { language -> onChange { it.copy(language = language) } },
            )
            VoiceInputLimitRow(locale, enabled = trial.active == null)
            VoiceChoiceRow(
                label = stringResource(R.string.desktop_voice_recognition_source),
                modifier = Modifier.testTag("voice.recognition-source"),
                options = voiceSourceOptions(
                    voice.recognition.source == AudioSource.PROVIDER || capability.providerRecognition?.supported == true || capability.providerRecognitionProfiles.isNotEmpty(),
                ),
                selected = voice.recognition.source.value,
                detail = when {
                    capability.recognitionRoute == null -> null
                    capability.microphonePermission != VoicePermissionStatus.Granted -> permissionLabel
                    else -> routeSummary(capability.recognitionRoute, capability.recognitionReadiness)
                },
                needsAttention = capability.microphonePermission != VoicePermissionStatus.Granted ||
                    capability.recognitionReadiness != AudioReadiness.AVAILABLE,
                onSelect = { source ->
                    onChange { current ->
                        current.copy(
                            recognition = current.recognition.copy(
                                source = AudioSource(source),
                                offlineModelId = if (source == AudioSource.OFFLINE.value) current.recognition.offlineModelId else null,
                            ),
                        )
                    }
                },
            )
            if (voice.recognition.source == AudioSource.OFFLINE) {
                VoiceChoiceRow(
                    label = stringResource(R.string.audio_offline_recognition_models),
                    options = offlineModelOptions(GeneratedModelKind.Stt, modelStates, modelLanguage),
                    selected = voice.recognition.offlineModelId.orEmpty(),
                    onSelect = { modelId ->
                        onChange { current ->
                            current.copy(recognition = current.recognition.copy(offlineModelId = modelId.ifBlank { null }))
                        }
                    },
                )
            }
            if (voice.recognition.source == AudioSource.PROVIDER) {
                ProviderAudioControls(
                    voice.recognition.cloud, capability.providerRecognition, capability.providerRecognitionProfiles,
                    accounts, onProviderSettings,
                ) { cloud -> onChange { it.copy(recognition = it.recognition.copy(cloud = cloud)) } }
            }
            AudioTrialRow(trial, true, capability.recognitionRoute?.effective?.source ?: voice.recognition.source, saving || saveError != null)
        }

        // MARK: Output
        VoiceSection(stringResource(R.string.audio_settings_output), LXIconName.AudioWave) {
            VoiceChoiceRow(
                label = stringResource(R.string.desktop_voice_speech_source),
                modifier = Modifier.testTag("voice.speech-source"),
                options = voiceSourceOptions(
                    voice.speech.source == AudioSource.PROVIDER || capability.providerSpeech?.supported == true || capability.providerSpeechProfiles.isNotEmpty(),
                ),
                selected = voice.speech.source.value,
                detail = routeSummary(capability.speechRoute, capability.speechReadiness),
                needsAttention = capability.speechReadiness != AudioReadiness.AVAILABLE,
                onSelect = { source ->
                    onChange { current ->
                        current.copy(
                            speech = current.speech.copy(
                                source = AudioSource(source),
                                offlineModelId = if (source == AudioSource.OFFLINE.value) current.speech.offlineModelId else null,
                                voice = current.speech.voice?.takeIf { it.source.value == source },
                            ),
                        )
                    }
                },
            )
            if (voice.speech.source == AudioSource.OFFLINE) {
                VoiceChoiceRow(
                    label = stringResource(R.string.audio_offline_speech_models),
                    options = offlineModelOptions(GeneratedModelKind.Tts, modelStates, modelLanguage),
                    selected = voice.speech.offlineModelId.orEmpty(),
                    onSelect = { modelId ->
                        val selectedModel = modelId.ifBlank { null }
                        onChange { current ->
                            current.copy(
                                speech = current.speech.copy(
                                    offlineModelId = selectedModel,
                                    voice = current.speech.voice?.takeIf { it.modelId == selectedModel },
                                ),
                            )
                        }
                    },
                )
            }
            if (voice.speech.source == AudioSource.PROVIDER) {
                ProviderAudioControls(
                    voice.speech.cloud, capability.providerSpeech, capability.providerSpeechProfiles,
                    accounts, onProviderSettings,
                ) { cloud -> onChange { it.copy(speech = it.speech.copy(cloud = cloud, voice = null)) } }
            }
            val voiceChoices = when (voice.speech.source) {
                AudioSource.AUTOMATIC -> capability.systemVoiceOptions + capability.offlineVoiceOptions
                AudioSource.SYSTEM -> capability.systemVoiceOptions
                AudioSource.OFFLINE -> capability.offlineVoiceOptions.filter {
                    voice.speech.offlineModelId == null || it.selection?.modelId == voice.speech.offlineModelId
                }
                AudioSource.PROVIDER -> capability.voiceOptions.filter { it.source == VoiceOptionSource.Provider }
                else -> emptyList()
            }
            VoiceChoiceRow(
                label = stringResource(R.string.voice_voice_name),
                options = listOf(RadioOption("", when (voice.speech.source) {
                    AudioSource.SYSTEM -> stringResource(R.string.settings_voice_system_default)
                    AudioSource.PROVIDER -> catalogDefaultLabel
                    else -> stringResource(R.string.audio_settings_default)
                })) +
                    voiceChoices.map { option -> RadioOption(option.id, option.label, option.details) },
                selected = voice.speech.voice?.let { requested ->
                    voiceChoices.firstOrNull { it.selection == requested }?.id ?: "unavailable"
                } ?: "",
                onSelect = { key ->
                    val option = voiceChoices.firstOrNull { it.id == key }
                    if (option == null) {
                        onChange { current -> current.copy(speech = current.speech.copy(voice = null)) }
                    } else {
                        val selection = checkNotNull(option.selection)
                        onChange { current ->
                            current.copy(
                                speech = current.speech.copy(
                                    source = selection.source,
                                    offlineModelId = selection.modelId.takeIf { selection.source == AudioSource.OFFLINE },
                                    cloud = if (selection.source == AudioSource.PROVIDER) {
                                        current.speech.cloud.copy(modelId = selection.modelId)
                                    } else {
                                        current.speech.cloud
                                    },
                                    voice = selection,
                                ),
                            )
                        }
                    }
                },
            )
            if (voice.speech.source == AudioSource.PROVIDER) {
                SettingsRow(
                    label = stringResource(R.string.voice_speech_rate),
                    value = "1.0×",
                    sub = stringResource(R.string.audio_cloud_rate_fixed),
                    chevron = false,
                )
                if (voice.rate != 1.0) {
                    SettingsRow(
                        label = stringResource(R.string.audio_cloud_rate_reset),
                        sub = String.format(Locale.US, "%.1f×", voice.rate),
                        onTap = { onChange { current -> current.copy(rate = 1.0) } },
                    )
                }
            } else {
                VoiceRateControl(voice.rate.toFloat()) { rate ->
                    onChange { current -> current.copy(rate = rate.toDouble()) }
                }
            }
            SettingsRow(
                label = stringResource(R.string.voice_auto_play),
                sub = stringResource(R.string.settings_voice_playback_footer),
                chevron = false,
            ) {
                LXToggle(
                    checked = voice.autoPlayReplies,
                    onCheckedChange = { enabled -> onChange { current -> current.copy(autoPlayReplies = enabled) } },
                )
            }
            AudioTrialRow(trial, false, capability.speechRoute?.effective?.source ?: voice.speech.source, saving || saveError != null)
        }

        if (saveError != null) {
            Text(
                saveError,
                color = t.danger,
                fontSize = androidx.compose.material3.MaterialTheme.typography.bodySmall.fontSize,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp),
            )
        }

        VoiceSection(stringResource(R.string.audio_conversation_section), LXIconName.Message) {
            val realtime = voice.conversation.mode == "realtime"
            val canChooseMode = capability.realtimeConversationSupported || realtime
            VoiceChoiceRow(
                label = stringResource(R.string.desktop_voice_conversation_mode),
                modifier = Modifier.testTag("voice.conversation-mode"),
                enabled = canChooseMode,
                detail = if (realtime) stringResource(R.string.audio_independent_guide)
                    else stringResource(R.string.audio_agent_explanation),
                options = buildList {
                    add(RadioOption("agent", stringResource(R.string.audio_agent_conversation)))
                    if (canChooseMode) {
                        add(RadioOption("realtime", stringResource(R.string.audio_realtime_conversation)))
                    }
                },
                selected = voice.conversation.mode,
                onSelect = { mode -> onChange { it.copy(conversation = it.conversation.copy(mode = mode)) } },
            )
            if (realtime) {
                VoiceChoiceRow(
                    label = stringResource(R.string.audio_realtime_interaction),
                    options = listOf(RadioOption("turn_based", stringResource(R.string.audio_realtime_turn_based)), RadioOption("interruptible", stringResource(R.string.audio_realtime_interruptible))),
                    selected = voice.conversation.interaction,
                    detail = stringResource(if (voice.conversation.interaction == "interruptible")
                        R.string.audio_duplex_hint else R.string.audio_realtime_turn_based_detail),
                    onSelect = { interaction ->
                        onChange { it.copy(conversation = it.conversation.copy(interaction = interaction)) }
                    },
                )
                ProviderAudioControls(
                    voice.conversation.cloud, capability.providerRealtime, capability.providerRealtimeProfiles,
                    accounts, onProviderSettings,
                ) { cloud -> onChange { it.copy(conversation = it.conversation.copy(cloud = cloud, voice = null)) } }
                if ((voice.conversation.cloud.modelId ?: capability.providerRealtime?.modelId)?.startsWith("qwen") == true) {
                    androidx.compose.material3.OutlinedTextField(
                        colors = lingxiOutlinedColors(),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                        value = voice.conversation.cloud.workspaceId.orEmpty(), singleLine = true,
                        label = { androidx.compose.material3.Text(stringResource(R.string.audio_qwen_workspace)) },
                        onValueChange = { id -> onChange { it.copy(conversation = it.conversation.copy(
                            cloud = it.conversation.cloud.copy(workspaceId = id.trim().ifEmpty { null }))) } }
                    )
                }
                val realtimeVoices = capability.providerRealtime?.voices.orEmpty()
                    .filter { it.selection.modelId == capability.providerRealtime?.modelId }
                if (realtimeVoices.isNotEmpty()) {
                    VoiceChoiceRow(
                        label = stringResource(R.string.voice_voice_name),
                        options = listOf(RadioOption("", catalogDefaultLabel)) +
                            realtimeVoices.map { RadioOption(it.selection.id, it.label) },
                        selected = voice.conversation.voice?.id.orEmpty(),
                        onSelect = { id ->
                            onChange {
                                it.copy(
                                    conversation = it.conversation.copy(
                                        voice = realtimeVoices.firstOrNull { v -> v.selection.id == id }?.selection,
                                    ),
                                )
                            }
                        },
                    )
                }
                val recordingTarget = NativeReplyTarget.from(voice.conversation, capability.providerRealtime)
                if (recordingTarget != null && !saving && saveError == null) {
                    SettingsRow(
                        label = stringResource(R.string.audio_send_recording),
                        sub = recordingTarget.model,
                        value = stringResource(R.string.audio_independent_notice),
                        chevron = false,
                    )
                } else if (capability.providerRealtime?.available != true) {
                    SettingsRow(
                        label = stringResource(R.string.audio_realtime_unavailable),
                        sub = capability.providerRealtime?.accountIssue?.message ?: capability.providerRealtime?.reason,
                        chevron = false,
                    )
                }
            }
            var showGuide by rememberSaveable { mutableStateOf(false) }
            VoiceDisclosureRow(stringResource(R.string.audio_send_chat), showGuide) { showGuide = !showGuide }
            if (showGuide) {
                Text(stringResource(R.string.audio_chat_guide), style = MaterialTheme.typography.bodySmall,
                    color = t.text2, modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp))
            }
        }

        // MARK: Offline models, one by one
        VoiceSettingsDisclosure(
            title = stringResource(R.string.audio_settings_offline_models),
            detail = stringResource(R.string.voice_offline_models_installed_count_fmt,
                GeneratedVoiceModelCatalog.all.count { modelStates[it.id] == ModelState.Ready }),
            footer = stringResource(R.string.audio_offline_models_hint),
            initiallyOpen = voice.recognition.source == AudioSource.OFFLINE ||
                voice.speech.source == AudioSource.OFFLINE ||
                modelStates.values.any { it.isBusy || it is ModelState.Failed },
        ) {
            val models = GeneratedVoiceModelCatalog.all
            models.forEachIndexed { index, model ->
                OfflineModelRow(
                    model = model,
                    state = modelStates[model.id] ?: ModelState.NotInstalled,
                    displayName = model.localizedDisplayName(modelLanguage),
                    sizeLabel = Formatter.formatShortFileSize(context, model.approxSizeBytes),
                    isLast = index == models.lastIndex,
                )
            }
        }

        // MARK: Advanced & permissions
        VoiceSettingsDisclosure(
            title = stringResource(R.string.audio_settings_advanced),
            initiallyOpen = capability.microphonePermission != VoicePermissionStatus.Granted,
            detail = if (capability.microphonePermission != VoicePermissionStatus.Granted) permissionLabel else null,
            footer = stringResource(R.string.settings_voice_permissions_footer),
        ) {
            SettingsRow(
                label = stringResource(R.string.voice_microphone),
                value = permissionStatusLabel(capability.microphonePermission),
                onTap = if (capability.microphonePermission != VoicePermissionStatus.Granted) ({ context.startActivity(appSettingsIntent) }) else null,
                valueColor = if (capability.microphonePermission == VoicePermissionStatus.Granted) t.ok else t.text3,
                sub = if (capability.microphonePermission == VoicePermissionStatus.Granted) {
                    stringResource(R.string.voice_mic_permission_ok)
                } else {
                    stringResource(R.string.voice_mic_permission_enable_hint)
                },
            )
            if (voice.recognition.source == AudioSource.AUTOMATIC || voice.recognition.source == AudioSource.SYSTEM) SettingsRow(
                label = stringResource(R.string.settings_voice_system_recognizer),
                value = if (capability.platformRecognizerAvailable) {
                    stringResource(R.string.settings_status_on)
                } else {
                    stringResource(R.string.settings_voice_unavailable_short)
                },
                sub = if (capability.platformRecognizerAvailable) {
                    stringResource(R.string.settings_voice_android_system_sub)
                } else {
                    stringResource(R.string.voice_recognizer_unavailable_retry)
                },
                chevron = false,
            )
            SettingsRow(
                label = stringResource(R.string.settings_voice_blocking_issues),
                value = capability.blockingIssues.size.toString(),
                sub = issues.ifBlank { allClearLabel },
                isLast = true,
            )
        }
    }
}

@Composable
private fun VoiceInputLimitRow(locale: Locale, enabled: Boolean) {
    val context = LocalContext.current
    var limit by remember(context) { mutableStateOf(VoiceInputLimit.seconds(context)) }
    val options = remember(locale) {
        val formatter = MeasureFormat.getInstance(locale, MeasureFormat.FormatWidth.WIDE)
        VoiceInputLimit.options.map { seconds ->
            val amount = if (seconds < 60) Measure(seconds, MeasureUnit.SECOND)
                else Measure(seconds / 60, MeasureUnit.MINUTE)
            RadioOption(seconds.toString(), formatter.formatMeasures(amount))
        }
    }
    VoiceChoiceRow(
        label = stringResource(R.string.desktop_audio_duration),
        modifier = Modifier.testTag("voice.input-limit"),
        enabled = enabled,
        options = options,
        selected = limit.toString(),
        detail = stringResource(R.string.voice_input_limit_hint),
    ) { value ->
        limit = value.toInt()
        VoiceInputLimit.save(context, limit)
    }
}

@Composable
private fun voiceSourceOptions(providerAvailable: Boolean): List<RadioOption> =
    listOf(
        RadioOption(
            AudioSource.AUTOMATIC.value,
            stringResource(R.string.settings_voice_mode_automatic),
            stringResource(R.string.settings_voice_mode_automatic_sub),
        ),
        RadioOption(
            AudioSource.SYSTEM.value,
            stringResource(R.string.settings_voice_backend_system),
            stringResource(R.string.settings_voice_android_system_sub),
        ),
        RadioOption(
            AudioSource.OFFLINE.value,
            stringResource(R.string.settings_voice_mode_local_only),
            stringResource(R.string.settings_voice_mode_local_only_sub),
        ),
    ) + if (providerAvailable) {
        listOf(RadioOption(AudioSource.PROVIDER.value, stringResource(R.string.audio_settings_cloud_source)))
    } else {
        emptyList()
    }

@Composable
private fun offlineModelOptions(
    kind: GeneratedModelKind,
    modelStates: Map<String, ModelState>,
    language: String,
): List<RadioOption> {
    val installed = stringResource(R.string.audio_model_installed)
    val notInstalled = stringResource(R.string.audio_model_not_installed)
    return listOf(RadioOption("", stringResource(R.string.audio_language_default_model))) +
        GeneratedVoiceModelCatalog.all.filter { it.kind == kind }.map { model ->
            RadioOption(
                model.id,
                model.localizedDisplayName(language),
                model.languages.joinToString(", ") + " · " +
                    if (modelStates[model.id] == ModelState.Ready) installed else notInstalled,
            )
        }
}

/** A full-width continuous-looking track with native discrete adjustment semantics. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun VoiceRateControl(rate: Float, onRateChange: (Float) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val label = stringResource(R.string.voice_speech_rate)
    val valueLabel = String.format(Locale.US, "%.1f×", rate)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
            Text(valueLabel, style = MaterialTheme.typography.labelLarge, color = colors.onSurfaceVariant)
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { onRateChange(snapVoiceSpeed(rate - 0.1f)) },
                enabled = rate > 0.5f, modifier = Modifier.testTag("voice.rate.decrease")) {
                Icon(Icons.Outlined.Remove, contentDescription = stringResource(R.string.voice_rate_decrease))
            }
            Slider(
                value = rate.coerceIn(0.5f, 2f), onValueChange = { onRateChange(snapVoiceSpeed(it)) },
                valueRange = 0.5f..2f, steps = 14,
                modifier = Modifier.weight(1f).testTag("voice.rate")
                    .semantics { contentDescription = label; stateDescription = valueLabel },
                thumb = {
                    Box(Modifier.size(24.dp).shadow(2.dp, CircleShape)
                        .background(colors.primary, CircleShape))
                },
                track = { slider ->
                    SliderDefaults.Track(sliderState = slider, modifier = Modifier.height(4.dp),
                        thumbTrackGapSize = 0.dp, drawStopIndicator = null, drawTick = { _, _ -> })
                },
            )
            IconButton(onClick = { onRateChange(snapVoiceSpeed(rate + 0.1f)) },
                enabled = rate < 2f, modifier = Modifier.testTag("voice.rate.increase")) {
                Icon(Icons.Outlined.Add, contentDescription = stringResource(R.string.voice_rate_increase))
            }
        }
    }
    HorizontalDivider(color = LingXiTheme.palette.border, modifier = Modifier.padding(horizontal = 16.dp))
}

/** Progress has its own layout so model metadata can never truncate it. */
@Composable
internal fun OfflineModelProgress(state: ModelState, stateText: String) {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().padding(top = 6.dp).testTag("voice.model-progress"),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(stateText, style = MaterialTheme.typography.bodySmall,
            color = if (state is ModelState.Failed) colors.error else colors.onSurfaceVariant)
        when (state) {
            is ModelState.Downloading -> {
                val fraction = if (state.total > 0) (state.bytes.toDouble() / state.total).coerceIn(0.0, 1.0).toFloat() else null
                if (fraction != null) LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                else LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                Text(Formatter.formatShortFileSize(context, state.bytes.coerceAtLeast(0)) +
                    if (state.total > 0) " / " + Formatter.formatShortFileSize(context, state.total) else "",
                    style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
            }
            is ModelState.Queued, ModelState.Verifying, ModelState.Extracting ->
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            else -> Unit
        }
    }
}

/** One offline model: name, kind · size, state, and the one action that fits the state. */
@Composable
internal fun OfflineModelRow(
    model: GeneratedOfflineModelEntry,
    state: ModelState,
    displayName: String,
    sizeLabel: String,
    isLast: Boolean,
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var confirm by remember(model.id, state) { mutableStateOf(false) }
    var removing by remember(model.id) { mutableStateOf(false) }
    var blocked by remember(model.id, state) { mutableStateOf(false) }
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text(displayName) },
        text = { Text(stringResource(R.string.audio_remove_notice)) },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text(stringResource(R.string.common_cancel)) } },
        confirmButton = {
            TextButton(onClick = {
                confirm = false
                removing = true
                scope.launch {
                    try { blocked = !AndroidAudioServiceProvider.removeOfflineModel(context, model) }
                    finally { removing = false }
                }
            }) { Text(stringResource(R.string.common_delete)) }
        },
    )
    val t = LingXiTheme.palette
    val kind = stringResource(
        if (model.kind == GeneratedModelKind.Stt) R.string.settings_section_voice_input else R.string.audio_settings_output,
    )
    val stateText = when (state) {
        ModelState.NotInstalled -> stringResource(R.string.voice_model_state_not_installed)
        is ModelState.Queued -> stringResource(R.string.voice_model_state_queued)
        is ModelState.Downloading ->
            stringResource(R.string.voice_model_state_downloading) +
                if (state.total > 0) " ${(state.bytes.toDouble() / state.total * 100).coerceIn(0.0, 100.0).toInt()}%" else ""
        ModelState.Verifying -> stringResource(R.string.voice_model_state_verifying)
        ModelState.Extracting -> stringResource(R.string.voice_model_state_installing)
        ModelState.Ready -> stringResource(R.string.voice_model_state_ready)
        is ModelState.Failed -> stringResource(R.string.voice_model_state_failed) + ": " + state.message
    }
    val actionLabel = when {
        state == ModelState.Ready -> stringResource(R.string.common_delete)
        state.isBusy -> stringResource(R.string.common_cancel)
        state is ModelState.Failed -> stringResource(R.string.common_retry)
        else -> stringResource(R.string.voice_offline_download)
    }
    val actionColor: Color = if (state == ModelState.Ready) t.danger else t.accent
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(displayName, style = MaterialTheme.typography.bodyLarge, color = t.text,
                modifier = Modifier.weight(1f))
            TextButton(enabled = !removing, onClick = {
                when {
                    state == ModelState.Ready -> confirm = true
                    state.isBusy -> VoiceModelDownloader.cancel(model)
                    else -> VoiceModelDownloader.start(model)
                }
            }) { Text(actionLabel, color = actionColor) }
        }
        Text("$kind · $sizeLabel", style = MaterialTheme.typography.bodySmall, color = t.text2)
        OfflineModelProgress(state, stateText)
        if (blocked) Text(stringResource(R.string.voice_session_busy_retry), color = t.text2)
    }
    if (!isLast) HorizontalDivider(color = t.border, modifier = Modifier.padding(horizontal = 16.dp))
}

private val ModelState.isBusy: Boolean
    get() = this is ModelState.Queued || this is ModelState.Downloading ||
        this == ModelState.Verifying || this == ModelState.Extracting

/** Keep provider-level automatic routing alongside distinct, stable account choices. */
internal fun voiceAccountOptions(
    profiles: List<ProviderAudioProfileOption>, accounts: List<ProviderAccountRow>,
): List<RadioOption> {
    val labels = profiles.associate { it.profileId to it.label }
    val eligible = accounts.filter { it.enabled && it.executionBindingId in labels }
    val names = eligible.groupingBy { it.executionBindingId to it.displayName }.eachCount()
    return eligible.map { row ->
        val suffix = if (names[row.executionBindingId to row.displayName] != 1) " · ${row.accountId.takeLast(6)}" else ""
        RadioOption("account.${row.accountId}", "${labels[row.executionBindingId]} · ${row.displayName}$suffix")
    }
}

@Composable
private fun ProviderAudioControls(
    cloud: AudioCloudBinding,
    capability: ProviderAudioCapability?,
    profiles: List<ProviderAudioProfileOption>,
    accounts: List<ProviderAccountRow>,
    onProviderSettings: () -> Unit,
    onChange: (AudioCloudBinding) -> Unit,
) {
    val accountOptions = remember(profiles, accounts) { voiceAccountOptions(profiles, accounts) }
    // During refresh, never show the previous account's catalog or health on the new selection.
    val current = capability?.takeIf { cloud.binding != "explicit_profile" || it.profileId == cloud.profileId }
    VoiceChoiceRow(
        label = stringResource(R.string.audio_provider_binding),
        options = listOf(
            RadioOption("follow_session", stringResource(R.string.audio_follow_session)),
            RadioOption("explicit_profile", stringResource(R.string.audio_explicit_profile)),
        ),
        selected = cloud.binding,
        detail = if (cloud.binding == "follow_session") capability?.profileId?.let { id ->
            accountOptions.firstOrNull { it.value == id }?.label ?: profiles.firstOrNull { it.profileId == id }?.label ?: id
        } else null,
        onSelect = { onChange(cloud.copy(binding = it, modelId = null, workspaceId = null)) },
    )
    if (cloud.binding == "explicit_profile") {
        VoiceChoiceRow(
            label = stringResource(R.string.audio_provider_profile),
            options = listOf(RadioOption("", stringResource(R.string.audio_choose_profile))) +
                profiles.map { RadioOption(it.profileId, it.label, null) } + accountOptions,
            selected = cloud.profileId.orEmpty(),
            onSelect = { onChange(cloud.copy(profileId = it.ifBlank { null }, modelId = null, workspaceId = null)) },
        )
    }
    val models = current?.modelIds.orEmpty().filterNotNull()
    if (models.isNotEmpty()) {
        VoiceChoiceRow(
            label = stringResource(R.string.audio_model),
            options = listOf(RadioOption("", stringResource(R.string.audio_catalog_default))) +
                models.map { RadioOption(it, it) },
            selected = cloud.modelId.orEmpty(),
            detail = current?.modelId.takeIf { cloud.modelId == null },
            onSelect = { onChange(cloud.copy(modelId = it.ifBlank { null })) },
        )
    }
    SettingsRow(
        label = stringResource(R.string.audio_settings_account),
        value = stringResource(
            when (current?.accountIssue) {
                AudioAccountIssue.Quota -> R.string.provider_account_quota
                AudioAccountIssue.RateLimited -> R.string.provider_account_rate_limited
                AudioAccountIssue.Authentication -> R.string.provider_account_needs_auth
                AudioAccountIssue.Unavailable -> R.string.audio_guide_configuration_title
                null -> if (current?.available == true) R.string.audio_settings_connected else R.string.audio_guide_configuration_title
            },
        ),
        onTap = onProviderSettings,
    )
}

/**
 * Snap a raw slider value to the voice-rate grid: 0.1 increments clamped to the
 * 0.5x..2.0x range (the iOS `Slider(in: 0.5...2, step: 0.1)`). PURE so the
 * snapping is unit-testable on the plain JVM.
 */
fun snapVoiceSpeed(raw: Float): Float =
    (Math.round(raw * 10f) / 10f).coerceIn(0.5f, 2.0f)

@Composable
private fun readinessLabel(readiness: AudioReadiness): String = when (readiness) {
    AudioReadiness.AVAILABLE -> stringResource(R.string.settings_status_available)
    AudioReadiness.PERMISSION_REQUIRED -> stringResource(R.string.voice_permission_pending_label)
    AudioReadiness.DENIED -> stringResource(R.string.voice_permission_denied_label)
    AudioReadiness.UNAVAILABLE -> stringResource(R.string.settings_voice_unavailable_short)
}

@Composable
private fun permissionStatusLabel(status: VoicePermissionStatus): String = when (status) {
    VoicePermissionStatus.Granted -> stringResource(R.string.voice_permission_authorized_label)
    VoicePermissionStatus.Denied -> stringResource(R.string.voice_permission_denied_label)
    VoicePermissionStatus.Unknown -> stringResource(R.string.voice_permission_unknown_label)
}


@Composable
private fun routeSummary(route: AudioRouteResolution?, readiness: AudioReadiness): String? {
    if (route == null) return null
    if (readiness != AudioReadiness.AVAILABLE) return readinessLabel(readiness)
    val effective = route.effective ?: return stringResource(R.string.audio_guide_configuration_detail)
    if (route.requested.source != AudioSource.AUTOMATIC) return null
    val source = when (effective.source) {
        AudioSource.SYSTEM -> stringResource(R.string.audio_source_system)
        AudioSource.OFFLINE -> stringResource(R.string.voice_mode_on_device_title)
        else -> effective.profileId ?: effective.providerId ?: stringResource(R.string.audio_cloud_source)
    }
    return listOfNotNull(source, effective.modelId).joinToString(" · ")
}
