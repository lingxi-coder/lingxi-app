package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.ui.semantics.Role
import com.lingxi.code.settings.RadioOption
import kotlinx.coroutines.Job
import kotlinx.coroutines.withTimeoutOrNull
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.ModelSelectionSheet
import com.lingxi.code.project.BotVoice
import com.lingxi.code.voice.audio.AudioAccountIssue
import com.lingxi.code.voice.audio.VoiceSpeechPlayer

@Composable
internal fun BotVoiceEditor(
    initial: BotVoice?, dismiss: () -> Unit,
    catalog: @Composable (BotVoice, Int) -> BotVoiceCatalog = { voice, refresh -> rememberBotVoiceCatalog(voice, refresh) },
    save: (BotVoice?) -> Unit,
) {
    var voice by remember { mutableStateOf(initial ?: BotVoice()) }
    val context = LocalContext.current.applicationContext
    // Merely editing a preference must not acquire an audio owner or start the native service.
    val player = remember(context) { lazy { VoiceSpeechPlayer(context) } }
    DisposableEffect(player) { onDispose { if (player.isInitialized()) player.value.dispose() } }
    var failed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    var preview by remember { mutableStateOf<Job?>(null) }
    var manual by remember(voice.source) { mutableStateOf(false) }
    val choices = catalog(voice, refresh)
    val missing = !choices.loading && choices.missing(voice)
    fun stop() {
        if (preview != null) {
            player.value.stop()
            preview = null
        }
    }
    LaunchedEffect(voice, choices.cloud, missing) {
        stop()
        failed = false
    }
    LaunchedEffect(preview) {
        val job = preview ?: return@LaunchedEffect
        val finished = withTimeoutOrNull(30_000) { job.join() }
        if (preview === job) {
            if (finished == null) { stop(); failed = true }
            preview = null
        }
    }
    val sample = stringResource(R.string.voice_preview_default_text)
    ModelSelectionSheet(stringResource(R.string.bot_voice_title), dismiss) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.bot_voice_hint), style = MaterialTheme.typography.bodySmall)
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf("follow" to R.string.bot_voice_follow, "voice" to R.string.bot_voice_always,
                    "text" to R.string.bot_voice_text).forEach { (reply, title) ->
                    FilterChip(voice.reply == reply, { voice = voice.copy(reply = reply) },
                        label = { Text(stringResource(title)) }, modifier = Modifier.weight(1f).testTag("bots.voice.$reply"))
                }
            }
            Text(stringResource(R.string.audio_source_title))
            listOf("inherit" to R.string.bot_voice_follow, "system" to R.string.audio_source_system,
                "offline" to R.string.audio_settings_offline_models, "provider" to R.string.audio_provider_profile)
                .chunked(2).forEach { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        row.forEach { (source, title) ->
                            FilterChip(voice.source == source, {
                                if (voice.source != source) voice = BotVoice(voice.reply, source)
                            }, label = { Text(stringResource(title)) }, modifier = Modifier.weight(1f).testTag("bots.voice.$source"))
                        }
                    }
                }
            if (voice.source != "inherit") {
                if (voice.source == "provider") {
                    BotVoicePicker("profile", R.string.audio_provider_profile, R.string.audio_choose_profile,
                        voice.profile, choices.profiles) { voice = voice.selectProfile(it) }
                }
                if (voice.source == "offline" || voice.source == "provider") {
                    BotVoicePicker("model", R.string.audio_settings_model,
                        if (voice.source == "offline") R.string.audio_language_default_model else R.string.audio_catalog_default,
                        voice.model, choices.models) { voice = voice.selectModel(it) }
                }
                BotVoicePicker("voice", R.string.bot_voice_choice, R.string.audio_settings_default,
                    voice.voice, choices.voices) { voice = choices.select(voice, it) }
                if (choices.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (missing) {
                    Text(stringResource(when (choices.issue) {
                        AudioAccountIssue.Quota -> R.string.audio_guide_quota_detail
                        AudioAccountIssue.RateLimited -> R.string.provider_account_rate_limited
                        AudioAccountIssue.Authentication -> R.string.provider_account_needs_auth
                        else -> R.string.bot_voice_missing
                    }), color = MaterialTheme.colorScheme.error)
                    if (voice.source == "offline") Text(stringResource(R.string.audio_offline_models_hint))
                    else TextButton(onClick = { refresh++ }) { Text(stringResource(R.string.common_retry)) }
                }
                TextButton(onClick = { manual = !manual }) {
                    Text(stringResource(if (manual) R.string.chat_tool_show_less else R.string.bot_voice_manual))
                }
                if (manual) {
                    if (voice.source == "provider") OutlinedTextField(voice.profile, { voice = voice.selectProfile(it) },
                        label = { Text(stringResource(R.string.bot_voice_profile)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    if (voice.source != "system") OutlinedTextField(voice.model, { voice = voice.selectModel(it) },
                        label = { Text(stringResource(R.string.bot_voice_model)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(voice.voice, { voice = voice.copy(voice = it) },
                        label = { Text(stringResource(R.string.bot_voice_id)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                }
            }
            if (!choices.cloud && voice.source != "provider") {
                Text(stringResource(R.string.voice_speech_rate) + " · " +
                    (voice.rate?.let { "%.2f×".format(it) } ?: stringResource(R.string.bot_voice_follow)))
                Slider((voice.rate ?: 1.0).toFloat(), { voice = voice.copy(rate = it.toDouble()) },
                    valueRange = 0.5f..2f, steps = 29)
                if (voice.rate != null) TextButton(onClick = { voice = voice.copy(rate = null) },
                    modifier = Modifier.testTag("bots.voice.rate.inherit")) { Text(stringResource(R.string.bot_voice_follow)) }
            }
            if (!voice.valid()) Text(stringResource(R.string.bot_voice_invalid), color = MaterialTheme.colorScheme.error)
            if (failed) Text(stringResource(R.string.voice_preview_interrupted), color = MaterialTheme.colorScheme.error)
            TextButton(onClick = { voice = BotVoice() }) { Text(stringResource(R.string.bot_voice_reset)) }
            Row {
                TextButton(enabled = preview != null || (voice.valid() && !choices.loading && !missing),
                    modifier = Modifier.testTag("bots.voice.preview"), onClick = {
                        if (preview != null) stop() else {
                            failed = false
                            preview = player.value.speakAsync(sample, foregroundUserInitiated = true,
                                botVoice = voice, onError = { failed = true })
                        }
                    }) {
                    Text(stringResource(when {
                        preview != null -> R.string.composer_stop
                        choices.cloud -> R.string.audio_preview_cloud
                        else -> R.string.voice_preview
                    }))
                }
                Spacer(Modifier.weight(1f))
                Button(enabled = voice.valid(), onClick = { stop(); save(voice.takeUnless { it == BotVoice() }) },
                    modifier = Modifier.testTag("bots.voice.apply")) { Text(stringResource(R.string.common_save)) }
            }
        }
    }
}

@Composable
private fun BotVoicePicker(
    field: String, title: Int, automatic: Int, value: String, options: List<RadioOption>, choose: (String) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    val default = stringResource(automatic)
    val selected = options.firstOrNull { it.value == value }
    val label = selected?.label ?: value.ifEmpty { default }
    OutlinedButton(onClick = { open = true }, enabled = options.isNotEmpty() || value.isNotEmpty(),
        modifier = Modifier.fillMaxWidth().testTag("bots.voice.pick.$field")) {
        Text(stringResource(title), modifier = Modifier.weight(1f))
        Text(label, modifier = Modifier.weight(1.3f), maxLines = 2)
    }
    if (!open) return
    var query by remember { mutableStateOf("") }
    val filtered = remember(query, options, default) {
        val term = query.trim()
        listOf(RadioOption("", default)) + options.filter {
            it.label.contains(term, true) || it.value.contains(term, true) || it.sub?.contains(term, true) == true
        }
    }
    AlertDialog(
        onDismissRequest = { open = false },
        title = { Text(stringResource(title)) },
        text = {
            Column {
                if (options.size > 6) OutlinedTextField(query, { query = it }, singleLine = true,
                    label = { Text(stringResource(R.string.bot_voice_search)) }, modifier = Modifier.fillMaxWidth())
                LazyColumn(Modifier.heightIn(max = 384.dp)) {
                    items(filtered, key = { it.value }) { item ->
                        ListItem(headlineContent = { Text(item.label) },
                            supportingContent = item.sub?.let { detail -> { Text(detail) } },
                            trailingContent = { RadioButton(value == item.value, onClick = null) },
                            modifier = Modifier.selectable(value == item.value, role = Role.RadioButton) {
                                choose(item.value)
                                open = false
                            })
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { open = false }) { Text(stringResource(R.string.common_cancel)) } },
    )
}
