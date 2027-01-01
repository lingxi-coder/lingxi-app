package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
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
import com.lingxi.code.voice.audio.VoiceSpeechPlayer

@Composable
internal fun BotVoiceEditor(initial: BotVoice?, dismiss: () -> Unit, save: (BotVoice?) -> Unit) {
    var voice by remember { mutableStateOf(initial ?: BotVoice()) }
    val context = LocalContext.current.applicationContext
    // Merely editing a preference must not acquire an audio owner or start the native service.
    val player = remember(context) { lazy { VoiceSpeechPlayer(context) } }
    DisposableEffect(player) { onDispose { if (player.isInitialized()) player.value.dispose() } }
    var failed by remember { mutableStateOf(false) }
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
            if (voice.source == "provider") OutlinedTextField(voice.profile, { voice = voice.copy(profile = it) },
                label = { Text(stringResource(R.string.bot_voice_profile)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
            if (voice.source == "provider" || voice.source == "offline")
                OutlinedTextField(voice.model, { voice = voice.copy(model = it) },
                    label = { Text(stringResource(R.string.bot_voice_model)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
            if (voice.source != "inherit") OutlinedTextField(voice.voice, { voice = voice.copy(voice = it) },
                label = { Text(stringResource(R.string.bot_voice_id)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
            if (voice.source != "provider") {
                Text(stringResource(R.string.voice_speech_rate) + " · " +
                    (voice.rate?.let { "%.2f×".format(it) } ?: stringResource(R.string.bot_voice_follow)))
                Slider((voice.rate ?: 1.0).toFloat(), { voice = voice.copy(rate = it.toDouble()) },
                    valueRange = 0.5f..2f, steps = 29)
            }
            if (!voice.valid()) Text(stringResource(R.string.bot_voice_invalid), color = MaterialTheme.colorScheme.error)
            if (failed) Text(stringResource(R.string.voice_preview_interrupted), color = MaterialTheme.colorScheme.error)
            TextButton(onClick = { voice = BotVoice() }) { Text(stringResource(R.string.bot_voice_reset)) }
            Row {
                TextButton(enabled = voice.valid(), onClick = {
                    failed = false
                    if (player.isInitialized()) player.value.stop()
                    player.value.speakAsync(sample, foregroundUserInitiated = true, botVoice = voice, onError = { failed = true })
                }) { Text(stringResource(R.string.voice_preview)) }
                Spacer(Modifier.weight(1f))
                Button(enabled = voice.valid(), onClick = { save(voice.takeUnless { it == BotVoice() }) },
                    modifier = Modifier.testTag("bots.voice.apply")) { Text(stringResource(R.string.common_save)) }
            }
        }
    }
}
