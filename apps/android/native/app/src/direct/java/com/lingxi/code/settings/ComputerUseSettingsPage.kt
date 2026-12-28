package com.lingxi.code.settings

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import android.text.format.DateFormat
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.LXToggle
import com.lingxi.code.computeruse.COMPUTER_USE_CHANNEL_ID
import com.lingxi.code.computeruse.ComputerUseApp
import com.lingxi.code.computeruse.ComputerUseCaptureMode
import com.lingxi.code.computeruse.ComputerUseConfiguration
import com.lingxi.code.computeruse.ComputerUseFeatureProvider
import com.lingxi.code.computeruse.ComputerUseGrant
import com.lingxi.code.computeruse.ComputerUseSessionState
import com.lingxi.code.computeruse.ComputerUseTier
import com.lingxi.code.computeruse.computerUseNotificationsEnabled
import com.lingxi.code.computeruse.shouldActivateMicrophoneForegroundService
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.voice.audio.AudioConfigurationV4
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import java.util.Date
import java.util.Locale

@Composable
fun ComputerUseSettingsPage(
    voice: AudioConfigurationV4,
    capability: VoiceCapabilitySnapshot,
    onOpenAudioSettings: () -> Unit,
    onOpenBrowserSettings: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val resources = LocalResources.current
    val feature = ComputerUseFeatureProvider
    val state by feature.state.collectAsState()
    val configuration by feature.configuration.collectAsState()
    val active = state.sessionState != ComputerUseSessionState.Inactive
    var refresh by remember { mutableStateOf(0) }
    val inventory = if (active) null else rememberComputerUseApps(refresh = refresh)
    val apps = inventory?.getOrNull().orEmpty()
    val grants = if (active) state.grants else remember(apps, configuration.appSelections) {
        requestedComputerUseGrants(apps, configuration.appSelections)
    }
    var pickerOpen by rememberSaveable(active) { mutableStateOf(false) }
    var confirmingClear by remember { mutableStateOf(false) }
    var pendingStart by remember { mutableStateOf<ComputerUseSessionRequest?>(null) }
    var startFeedback by remember { mutableStateOf<String?>(null) }
    var notificationsEnabled by remember { mutableStateOf(computerUseNotificationsEnabled(context)) }
    var notificationsDenied by rememberSaveable { mutableStateOf(false) }
    var microphoneGranted by remember { mutableStateOf(context.hasPermission(Manifest.permission.RECORD_AUDIO)) }
    LifecycleResumeEffect(context) {
        notificationsEnabled = computerUseNotificationsEnabled(context)
        microphoneGranted = context.hasPermission(Manifest.permission.RECORD_AUDIO)
        onPauseOrDispose { }
    }

    fun changePermission(packageName: String, tier: ComputerUseTier?) {
        if (feature.state.value.sessionState != ComputerUseSessionState.Inactive) return
        val current = feature.configuration.value
        if (current.appSelections[packageName] == tier) return
        val selections = current.appSelections.toMutableMap()
        if (tier == null) selections.remove(packageName) else selections[packageName] = tier
        feature.updateConfiguration(context, current.copy(appSelections = selections))
    }

    // Android 10 can pause this page while the system capture prompt is
    // open. Check the same reviewed permissions again when its result arrives.
    fun reviewStillValid(request: ComputerUseSessionRequest): Boolean {
        microphoneGranted = context.hasPermission(Manifest.permission.RECORD_AUDIO)
        notificationsEnabled = computerUseNotificationsEnabled(context)
        val current = feature.state.value
        val valid = current.sessionState == ComputerUseSessionState.Inactive && current.serviceEnabled &&
            notificationsEnabled && request.matches(feature.configuration.value, microphoneGranted)
        if (!valid) startFeedback = resources.getString(R.string.settings_cu_start_failed)
        return valid
    }

    fun startSession(request: ComputerUseSessionRequest, projectionData: Intent? = null) {
        if (!reviewStillValid(request)) return
        feature.start(
            context = context,
            grants = request.grants,
            includeSystemUi = request.grants.any { it.systemUi },
            projectionResultCode = projectionData?.let { Activity.RESULT_OK },
            projectionData = projectionData,
        ).onFailure { error ->
            startFeedback = error.message ?: resources.getString(R.string.settings_cu_start_failed)
        }
    }
    val projectionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val request = pendingStart
        pendingStart = null
        if (request != null && result.resultCode == Activity.RESULT_OK && result.data != null) {
            startSession(request, result.data)
        } else {
            startFeedback = resources.getString(R.string.settings_cu_capture_cancelled)
        }
    }
    val notificationLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        notificationsDenied = !granted
        notificationsEnabled = computerUseNotificationsEnabled(context)
    }
    fun openSettings(action: () -> Unit) {
        startFeedback = null
        runCatching(action).onFailure { startFeedback = resources.getString(R.string.settings_cu_settings_error) }
    }
    fun manageNotifications() {
        openSettings {
            if (Build.VERSION.SDK_INT >= 33 && !notificationsDenied &&
                !context.hasPermission(Manifest.permission.POST_NOTIFICATIONS)
            ) {
                notificationLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                val intent = if (!notificationsEnabled && NotificationManagerCompat.from(context).areNotificationsEnabled()) {
                    Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_CHANNEL_ID, COMPUTER_USE_CHANNEL_ID)
                } else {
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                }
                context.startActivity(intent.putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
            }
        }
    }
    val microphoneLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        microphoneGranted = granted
        val current = feature.configuration.value
        if (current.listenEnabled != granted) {
            updateComputerUseConfiguration(
                context = context,
                feature = feature,
                configuration = current.copy(listenEnabled = granted),
            )
        }
    }
    val t = LingXiTheme.palette
    val action = computerUseSetupAction(
        sessionState = state.sessionState,
        connected = state.serviceEnabled,
        notificationsEnabled = notificationsEnabled,
        inventory = inventory,
        hasSelection = grants.isNotEmpty(),
    )
    // Review the actual request each time. A prior session may have used
    // broader permissions than the current task needs.
    var review by remember(action) { mutableStateOf<ComputerUseSessionRequest?>(null) }
    review?.let { request ->
        ComputerUseSessionReview(
            request = request,
            onDismiss = { review = null },
            onStart = {
                review = null
                runCatching {
                    val projection = feature.mediaProjectionRequest(context)
                    if (projection == null) startSession(request)
                    else if (reviewStillValid(request)) {
                        pendingStart = request
                        projectionLauncher.launch(projection)
                    }
                }.onFailure {
                    pendingStart = null
                    startFeedback = resources.getString(R.string.settings_cu_start_failed)
                }
            },
        )
    }
    if (!active && pickerOpen && inventory?.isSuccess == true) {
        ComputerUseAppPicker(
            apps = apps,
            selectedPackages = configuration.appSelections.keys,
            onSelect = {
                changePermission(it.packageName, ComputerUseTier.Read)
                pickerOpen = false
            },
            onDismiss = { pickerOpen = false },
        )
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier
                .fillMaxWidth()
                .background(t.surface, RoundedCornerShape(14.dp))
                .padding(16.dp),
        ) {
            Text(stringResource(R.string.settings_cu_direct_title), color = t.text, fontWeight = FontWeight.SemiBold)
            if (active) {
                Text(
                    stringResource(R.string.settings_cu_session_status_fmt, state.sessionState.label(), state.captureMode.label()),
                    color = t.text2,
                )
                state.expiresAtMs?.let {
                    Text(stringResource(R.string.settings_cu_expires_fmt, DateFormat.getTimeFormat(context).format(Date(it))),
                        color = t.text2, fontSize = 13.sp)
                }
                state.activePackage?.let {
                    Text(stringResource(R.string.settings_cu_current_app_fmt, it), color = t.text3, fontSize = 12.sp)
                }
            } else {
                Text(stringResource(R.string.settings_cu_direct_desc), color = t.text2, fontSize = 13.sp)
                if (inventory?.isFailure == true) {
                    Text(stringResource(R.string.settings_cu_apps_error), color = t.danger)
                }
            }
            (startFeedback ?: state.lastError)?.let {
                Text(it, color = t.danger, fontSize = 13.sp)
            }
            Button(
                enabled = action != ComputerUseSetupAction.Loading && pendingStart == null &&
                    state.sessionState != ComputerUseSessionState.Stopping,
                onClick = {
                    startFeedback = null
                    when (action) {
                        ComputerUseSetupAction.Stop -> feature.stop(context)
                        ComputerUseSetupAction.Accessibility -> openSettings { feature.openAccessibilitySettings(context) }
                        ComputerUseSetupAction.Notifications -> manageNotifications()
                        ComputerUseSetupAction.Retry -> refresh++
                        ComputerUseSetupAction.Loading -> Unit
                        ComputerUseSetupAction.SelectApp -> pickerOpen = true
                        ComputerUseSetupAction.Start ->
                            review = ComputerUseSessionRequest(grants, configuration, microphoneGranted)
                    }
                },
                modifier = Modifier.fillMaxWidth().sizeIn(minHeight = 52.dp),
            ) {
                Text(stringResource(when (action) {
                    ComputerUseSetupAction.Stop -> R.string.settings_cu_stop_now
                    ComputerUseSetupAction.Accessibility -> R.string.settings_cu_enable_a11y
                    ComputerUseSetupAction.Notifications -> if (notificationsDenied) R.string.settings_notif_open_system else R.string.settings_notif_enabled
                    ComputerUseSetupAction.Retry -> R.string.common_retry
                    ComputerUseSetupAction.Loading -> R.string.remote_loading
                    ComputerUseSetupAction.SelectApp -> R.string.settings_cu_search_apps
                    ComputerUseSetupAction.Start -> R.string.settings_cu_start_session
                }))
            }
        }

        SettingsSection {
            SettingsRow(
                label = stringResource(if (state.serviceEnabled) R.string.settings_cu_a11y_connected else R.string.settings_cu_a11y_not_enabled),
                sub = if (state.serviceEnabled) null else stringResource(R.string.settings_cu_allow_hint),
                icon = LXIconName.Computer,
                iconColor = if (state.serviceEnabled) t.ok else t.statusTesting,
                onTap = { openSettings { feature.openAccessibilitySettings(context) } },
            )
            SettingsRow(
                label = stringResource(if (notificationsEnabled) R.string.settings_cu_notification_enabled else R.string.settings_notifications),
                sub = if (notificationsEnabled) null else stringResource(R.string.settings_cu_notification_required),
                icon = LXIconName.Bell,
                iconColor = if (notificationsEnabled) t.ok else t.statusTesting,
                onTap = { manageNotifications() },
                isLast = true,
            )
        }
        if (active || inventory?.isSuccess == true) {
            ComputerUseAppPermissions(
                grants = grants,
                active = active,
                onAdd = { pickerOpen = true },
                onChange = ::changePermission,
            )
        }

        if (onOpenBrowserSettings != null) {
            SettingsSection(label = stringResource(R.string.settings_browser_title)) {
                SettingsRow(
                    label = stringResource(R.string.settings_browser_manage),
                    sub = stringResource(R.string.settings_browser_android_supported),
                    isLast = true,
                    onTap = onOpenBrowserSettings,
                )
            }
        }

        SettingsSection(
            label = stringResource(R.string.settings_cu_section_audio),
            footer = stringResource(R.string.settings_cu_audio_footer),
        ) {
            SettingsRow(
                label = stringResource(R.string.settings_cu_allow_listen),
                sub = if (microphoneGranted) {
                    stringResource(R.string.settings_cu_mic_granted)
                } else {
                    stringResource(R.string.settings_cu_mic_needed)
                },
                chevron = false,
            ) {
                LXToggle(
                    checked = configuration.listenEnabled && microphoneGranted,
                    onCheckedChange = { enabled ->
                        if (enabled && !microphoneGranted) {
                            microphoneLauncher.launch(Manifest.permission.RECORD_AUDIO)
                        } else {
                            updateComputerUseConfiguration(
                                context = context,
                                feature = feature,
                                configuration = feature.configuration.value.copy(listenEnabled = enabled),
                            )
                        }
                    },
                )
            }
            Column(
                verticalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        stringResource(R.string.settings_cu_max_listen),
                        color = t.text,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        stringResource(R.string.settings_cu_seconds_fmt, configuration.maxListenSeconds),
                        color = t.text3,
                        fontSize = 13.sp,
                    )
                }
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    listOf(5, 15, 30, 60).forEach { seconds ->
                        FilterChip(
                            selected = configuration.maxListenSeconds == seconds,
                            onClick = {
                                if (feature.configuration.value.maxListenSeconds == seconds) return@FilterChip
                                updateComputerUseConfiguration(
                                    context,
                                    feature,
                                    feature.configuration.value.copy(maxListenSeconds = seconds),
                                )
                            },
                            label = { Text("${seconds}s") },
                            modifier = Modifier.weight(1f).sizeIn(minHeight = 48.dp),
                        )
                    }
                }
            }
            SettingsRow(
                label = stringResource(R.string.settings_cu_allow_speak),
                sub = stringResource(R.string.settings_cu_speak_sub),
                chevron = false,
            ) {
                LXToggle(
                    checked = configuration.speakEnabled,
                    onCheckedChange = { enabled ->
                        updateComputerUseConfiguration(
                            context,
                            feature,
                            feature.configuration.value.copy(speakEnabled = enabled),
                        )
                    },
                )
            }
            SettingsRow(
                label = stringResource(R.string.settings_cu_audio_settings),
                sub = "${voiceLanguageLabel(capability.effectiveLanguage.ifBlank { voice.language })} · ${String.format(Locale.US, "%.1fx", voice.rate)} · ${capability.effectiveVoice?.label ?: stringResource(R.string.settings_voice_system_default)}",
                value = stringResource(R.string.common_open),
                isLast = true,
                onTap = onOpenAudioSettings,
            )
        }

        SettingsSection(
            label = stringResource(R.string.settings_linux_execution_boundary),
            footer = stringResource(R.string.settings_cu_boundary_footer),
        ) {
            SettingsRow(
                label = stringResource(R.string.settings_cu_agent_tools),
                value = "android_use",
                chevron = false,
            )
            SettingsRow(
                label = stringResource(R.string.settings_cu_background_exec),
                sub = stringResource(R.string.settings_cu_background_exec_sub),
                value = stringResource(R.string.permission_allow),
                chevron = false,
            )
            SettingsRow(
                label = stringResource(R.string.settings_cu_session_limit),
                sub = stringResource(R.string.settings_cu_session_limit_sub),
                value = stringResource(R.string.settings_cu_session_limit_value),
                chevron = false,
            )
            SettingsRow(
                label = stringResource(R.string.settings_cu_high_risk),
                sub = stringResource(R.string.settings_cu_high_risk_sub),
                value = stringResource(R.string.settings_cu_enforced),
                chevron = false,
                isLast = true,
            )
        }

        Text(
            stringResource(R.string.settings_cu_forbidden_note),
            color = t.text4,
            fontSize = 12.sp,
            modifier = Modifier.padding(bottom = 8.dp),
        )
        TextButton(
            onClick = { confirmingClear = true },
            modifier = Modifier.sizeIn(minHeight = 48.dp),
        ) {
            Text(stringResource(R.string.settings_cu_clear_audit))
        }
        if (confirmingClear) {
            ComputerUseClearAuditDialog(
                onClear = { feature.clearAudit(context) },
                onDismiss = { confirmingClear = false },
            )
        }
    }
}

@Composable
internal fun ComputerUseClearAuditDialog(onClear: suspend () -> Boolean, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var clearing by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val danger = LingXiTheme.palette.danger
    AlertDialog(
        title = { Text(stringResource(R.string.settings_cu_clear_audit)) },
        text = if (failed) {
            { Text(stringResource(R.string.settings_cu_clear_audit_failed), color = danger) }
        } else null,
        onDismissRequest = { if (!clearing) onDismiss() },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !clearing) { Text(stringResource(R.string.common_cancel)) }
        },
        confirmButton = {
            TextButton(
                enabled = !clearing,
                onClick = {
                    if (clearing) return@TextButton
                    clearing = true
                    failed = false
                    // Register the clear before any subsequent audit event can be enqueued.
                    scope.launch(start = CoroutineStart.UNDISPATCHED) {
                        if (onClear()) {
                            onDismiss()
                        } else {
                            failed = true
                            clearing = false
                        }
                    }
                },
            ) {
                Text(stringResource(when {
                    clearing -> R.string.remote_loading
                    failed -> R.string.common_retry
                    else -> R.string.common_delete
                }), color = danger)
            }
        },
    )
}

/** The displayed grants and audio settings stay fixed throughout consent. */
internal class ComputerUseSessionRequest(
    grants: List<ComputerUseGrant>,
    configuration: ComputerUseConfiguration,
    private val microphoneGranted: Boolean,
) {
    val grants = grants.toList()
    val configuration = configuration.copy(appSelections = configuration.appSelections.toMap())
    val listeningAllowed = shouldActivateMicrophoneForegroundService(configuration.listenEnabled, microphoneGranted)

    fun matches(current: ComputerUseConfiguration, microphoneGranted: Boolean): Boolean =
        configuration == current && this.microphoneGranted == microphoneGranted &&
            grants.isNotEmpty() && grants.all { current.appSelections[it.packageName] == it.tier }
}

@Composable
internal fun ComputerUseSessionReview(
    request: ComputerUseSessionRequest,
    onDismiss: () -> Unit,
    onStart: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_cu_app_access)) },
        text = {
            Column(
                modifier = Modifier.heightIn(max = 440.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                request.grants.forEach { grant ->
                    Column {
                        Text("${grant.label} · ${grant.tier.label()}", fontWeight = FontWeight.SemiBold)
                        if (!grant.systemUi) Text(grant.packageName, fontSize = 12.sp)
                    }
                }
                val enabled = stringResource(R.string.plugins_enabled)
                val disabled = stringResource(R.string.settings_badge_disabled)
                val listen = when {
                    request.listeningAllowed -> enabled
                    request.configuration.listenEnabled -> stringResource(R.string.voice_mic_permission_required)
                    else -> disabled
                }
                val speak = if (request.configuration.speakEnabled) enabled else disabled
                val duration = stringResource(R.string.settings_cu_seconds_fmt, request.configuration.maxListenSeconds)
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("${stringResource(R.string.settings_cu_allow_listen)} · $listen")
                    Text("${stringResource(R.string.settings_cu_max_listen)} · $duration")
                    Text("${stringResource(R.string.settings_cu_allow_speak)} · $speak")
                }
                Text(stringResource(R.string.settings_cu_direct_desc))
                Text(stringResource(R.string.settings_cu_background_exec_sub))
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    Text(stringResource(R.string.settings_cu_projection_hint))
                }
                Text(stringResource(R.string.settings_cu_forbidden_note))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.common_cancel)) }
        },
        confirmButton = {
            Button(onClick = onStart, enabled = request.grants.isNotEmpty()) {
                Text(stringResource(R.string.settings_cu_start_session))
            }
        },
    )
}

private fun updateComputerUseConfiguration(
    context: android.content.Context,
    feature: com.lingxi.code.computeruse.ComputerUseFeature,
    configuration: ComputerUseConfiguration,
) {
    if (feature.configuration.value != configuration) feature.updateConfiguration(context, configuration)
}

private fun Context.hasPermission(permission: String): Boolean =
    ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

internal enum class ComputerUseSetupAction { Stop, Accessibility, Notifications, Retry, Loading, SelectApp, Start }

internal fun computerUseSetupAction(
    sessionState: ComputerUseSessionState,
    connected: Boolean,
    notificationsEnabled: Boolean,
    inventory: Result<List<ComputerUseApp>>?,
    hasSelection: Boolean,
): ComputerUseSetupAction = when {
    sessionState != ComputerUseSessionState.Inactive -> ComputerUseSetupAction.Stop
    !connected -> ComputerUseSetupAction.Accessibility
    !notificationsEnabled -> ComputerUseSetupAction.Notifications
    inventory == null -> ComputerUseSetupAction.Loading
    inventory.isFailure -> ComputerUseSetupAction.Retry
    !hasSelection -> ComputerUseSetupAction.SelectApp
    else -> ComputerUseSetupAction.Start
}

@Composable
private fun voiceLanguageLabel(language: String): String = when (language) {
    "zh-CN" -> stringResource(R.string.onboarding_voice_language_zh)
    "en-US" -> stringResource(R.string.onboarding_voice_language_en)
    "ja-JP" -> stringResource(R.string.onboarding_voice_language_ja)
    else -> stringResource(R.string.settings_cu_lang_auto_detect)
}

@Composable
private fun ComputerUseSessionState.label(): String = when (this) {
    ComputerUseSessionState.Inactive -> stringResource(R.string.settings_cu_state_inactive)
    ComputerUseSessionState.Starting -> stringResource(R.string.settings_cu_state_starting)
    ComputerUseSessionState.Active -> stringResource(R.string.settings_cu_state_active)
    ComputerUseSessionState.AwaitingApproval -> stringResource(R.string.settings_cu_state_awaiting)
    ComputerUseSessionState.Stopping -> stringResource(R.string.settings_cu_state_stopping)
}

@Composable
private fun ComputerUseCaptureMode.label(): String = when (this) {
    ComputerUseCaptureMode.None -> stringResource(R.string.settings_linux_task_unavailable)
    ComputerUseCaptureMode.Accessibility -> "Accessibility"
    ComputerUseCaptureMode.MediaProjection -> "MediaProjection"
}
