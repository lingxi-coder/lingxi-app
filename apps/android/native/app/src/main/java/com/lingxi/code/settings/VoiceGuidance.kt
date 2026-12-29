package com.lingxi.code.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import com.lingxi.code.voice.AudioSetupGuidance
import com.lingxi.code.voice.audio.AudioAccountIssue
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioReadiness
import com.lingxi.code.voice.audio.AudioSource

/** Credential identity deliberately excludes health, display names and the directory revision. */
internal data class VoiceNoticeKey(
    val kind: String,
    val configuration: AudioConfigurationV4,
    val session: VoiceProbeSession?,
    val store: String,
    val accounts: Map<String, Long>,
)

internal data class VoiceNoticeRoute(
    val key: VoiceNoticeKey? = null,
    val name: String? = null,
    val exhausted: Boolean = false,
)

internal data class VoiceNoticeRoutes(
    val input: VoiceNoticeRoute = VoiceNoticeRoute(),
    val speech: VoiceNoticeRoute = VoiceNoticeRoute(),
    val realtime: VoiceNoticeRoute = VoiceNoticeRoute(),
) {
    val blocked get() = when {
        input.exhausted -> input
        realtime.exhausted -> realtime
        speech.exhausted -> speech
        else -> null
    }
    fun forFlow(native: Boolean): VoiceNoticeRoute? = when {
        native -> realtime.takeIf { it.exhausted }
        input.exhausted -> input
        else -> speech.takeIf { it.exhausted }
    }

    fun flowBlocked(native: Boolean) = forFlow(native) != null

    /** Direct failures can precede the health directory. Identify the actual
     * operation, then reject any result whose admitted credential is stale. */
    fun failureForFlow(admitted: VoiceNoticeRoutes, native: Boolean, speechFailed: Boolean): VoiceNoticeRoute? {
        fun operation(routes: VoiceNoticeRoutes) = when {
            native -> routes.realtime
            speechFailed -> routes.speech
            else -> routes.input
        }
        return operation(this).takeIf { it.key == operation(admitted).key }
    }

    fun exhausted(key: VoiceNoticeKey) = when (key.kind) {
        "recognition" -> input
        "speech" -> speech
        "realtime" -> realtime
        else -> null
    }?.let { it.key == key && it.exhausted } == true
}

internal fun VoiceCapabilitySnapshot.noticeRoutes(
    config: AudioConfigurationV4,
    accounts: ProviderAccountsState,
): VoiceNoticeRoutes {
    fun route(kind: String, unavailable: Boolean): VoiceNoticeRoute {
        val input = config.voiceProbeInput(kind) ?: return VoiceNoticeRoute()
        val selection = VoiceProviderSelection(kind, input, accounts, voiceSession)
        val preview = when (kind) {
            "recognition" -> providerRecognition
            "speech" -> providerSpeech
            else -> providerRealtime
        }
        return selection.notice(preview, unavailable)
    }
    return VoiceNoticeRoutes(
        route("recognition", config.recognition.source == AudioSource.PROVIDER || recognitionReadiness == AudioReadiness.UNAVAILABLE),
        route("speech", config.speech.source == AudioSource.PROVIDER || speechReadiness == AudioReadiness.UNAVAILABLE),
        route("realtime", true),
    )
}

// MainTabShell keeps Chat composed. Team and Friends consume its selected input
// without starting separate provider probes or publishing an unrelated preview.
internal val LocalVoiceInput = staticCompositionLocalOf<MutableState<VoiceNoticeRoute>?> { null }

@Composable
internal fun provideVoiceInput(route: VoiceNoticeRoute) {
    val input = LocalVoiceInput.current ?: return
    SideEffect { input.value = route }
}

/** A click on a known quota failure just reopens the live notice. Never copy
 * it into the independent runtime-error slot that outlives a cooldown. */
internal data class VoiceNoticeState(
    val failure: AudioSetupGuidance? = null,
    val dismissed: VoiceNoticeKey? = null,
    val failureRoute: VoiceNoticeRoute? = null,
) {
    fun quota(blocked: VoiceNoticeRoute?): VoiceNoticeRoute? =
        if (failure == AudioSetupGuidance.Quota) failureRoute else blocked?.takeUnless { it.key == dismissed }

    fun visible(blocked: VoiceNoticeRoute?): AudioSetupGuidance? =
        if (quota(blocked) != null) AudioSetupGuidance.Quota else failure

    fun dismiss(blocked: VoiceNoticeRoute?) = when {
        failure == AudioSetupGuidance.Quota -> VoiceNoticeState(dismissed = blocked?.key)
        blocked != null && blocked.key != dismissed -> copy(dismissed = blocked.key)
        else -> copy(failure = null)
    }

    fun request(guidance: AudioSetupGuidance?, blocked: VoiceNoticeRoute?, operation: VoiceNoticeRoute? = null) = when {
        guidance != AudioSetupGuidance.Quota -> copy(failure = guidance, failureRoute = null)
        blocked != null && (operation == null || blocked.key == operation.key) -> VoiceNoticeState()
        else -> VoiceNoticeState(failure = guidance, failureRoute = operation)
    }

    fun reconcile(blocked: VoiceNoticeRoute?, routes: VoiceNoticeRoutes? = null): VoiceNoticeState = when {
        dismissed != null && dismissed != blocked?.key -> copy(dismissed = null)
        failure == AudioSetupGuidance.Quota && failureRoute?.key?.let {
            it == blocked?.key || routes?.exhausted(it) == true
        } == true -> VoiceNoticeState()
        else -> this
    }
}

internal class VoiceNoticeController(
    val routes: VoiceNoticeRoutes, private val blocked: VoiceNoticeRoute?, cell: MutableState<VoiceNoticeState>,
) {
    private var state by cell
    val visible get() = state.visible(blocked)
    val quota get() = state.quota(blocked)
    fun dismiss() { state = state.dismiss(blocked) }
    fun request(guidance: AudioSetupGuidance?, operation: VoiceNoticeRoute? = routes.input) {
        state = state.request(guidance, blocked, operation)
    }
}

@Composable
internal fun rememberVoiceNotices(
    target: Any?, routes: VoiceNoticeRoutes, blocked: VoiceNoticeRoute? = routes.blocked,
): VoiceNoticeController {
    val state = remember(target, routes.input.key, routes.speech.key, routes.realtime.key) {
        mutableStateOf(VoiceNoticeState())
    }
    val controller = remember(routes, blocked, state) { VoiceNoticeController(routes, blocked, state) }
    SideEffect { state.value = state.value.reconcile(blocked, routes) }
    return controller
}

@Composable
internal fun VoiceNoticeController.quotaLabel(): String? {
    if (visible != AudioSetupGuidance.Quota) return null
    val route = quota ?: return null
    val operation = when (route.key?.kind) {
        "recognition" -> R.string.audio_settings_input
        "speech" -> R.string.audio_settings_output
        "realtime" -> R.string.audio_realtime_conversation
        else -> return null
    }
    return listOfNotNull(stringResource(operation), route.name).joinToString(" · ")
}
