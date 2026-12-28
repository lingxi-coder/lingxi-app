package com.lingxi.code.settings

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import com.lingxi.code.voice.audio.AudioConfigurationV4

@Suppress("UNUSED_PARAMETER")
@Composable
fun ComputerUseSettingsPage(
    voice: AudioConfigurationV4,
    capability: VoiceCapabilitySnapshot,
    onOpenAudioSettings: () -> Unit,
    onOpenBrowserSettings: (() -> Unit)? = null,
) {
    Blurb(stringResource(R.string.settings_cu_unavailable))
}
