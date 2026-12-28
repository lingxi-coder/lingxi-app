package com.lingxi.code.computeruse

import android.content.Context
import android.content.Intent
import com.lingxi.code.bindings.android.AndroidComputerUseHost
import kotlinx.coroutines.flow.StateFlow

internal const val SYSTEM_UI_PACKAGE = "com.android.systemui"

internal val SYSTEM_UI_GLOBAL_ACTIONS = setOf("home", "recents", "notifications", "quick_settings")

enum class ComputerUseTier {
    Read,
    Click,
    Full,
}

data class ComputerUseApp(
    val packageName: String,
    val label: String,
    val systemUi: Boolean = false,
)

data class ComputerUseGrant(
    val packageName: String,
    val label: String,
    val tier: ComputerUseTier,
    val systemUi: Boolean = false,
)

enum class ComputerUseCaptureMode {
    None,
    Accessibility,
    MediaProjection,
}

enum class ComputerUseSessionState {
    Inactive,
    Starting,
    Active,
    AwaitingApproval,
    Stopping,
}

data class ComputerUseUiState(
    val serviceEnabled: Boolean = false,
    val sessionState: ComputerUseSessionState = ComputerUseSessionState.Inactive,
    val captureMode: ComputerUseCaptureMode = ComputerUseCaptureMode.None,
    val activePackage: String? = null,
    val grants: List<ComputerUseGrant> = emptyList(),
    val sessionStartedAtMs: Long? = null,
    val expiresAtMs: Long? = null,
    val lastError: String? = null,
)

data class ComputerUseApproval(
    val id: String,
    val targetPackage: String,
    val action: String,
    val summary: String,
    val expiresAtMs: Long,
)

data class ComputerUseConfiguration(
    val listenEnabled: Boolean = false,
    val speakEnabled: Boolean = true,
    val maxListenSeconds: Int = 15,
    /**
     * Last app/tier choices shown by settings.
     *
     * These are only a convenience template. They do not become active grants
     * until the user explicitly starts a new Computer Use session.
     */
    val appSelections: Map<String, ComputerUseTier> = emptyMap(),
)

internal fun shouldActivateMicrophoneForegroundService(
    listenEnabled: Boolean,
    microphoneGranted: Boolean,
): Boolean = listenEnabled && microphoneGranted

interface ComputerUseFeature {
    val available: Boolean
    val state: StateFlow<ComputerUseUiState>
    val pendingApproval: StateFlow<ComputerUseApproval?>
    val configuration: StateFlow<ComputerUseConfiguration>

    fun attach(context: Context, onEmergencyStop: () -> Unit)

    fun listLaunchableApps(context: Context): List<ComputerUseApp>

    fun mediaProjectionRequest(context: Context): Intent?

    fun start(
        context: Context,
        grants: List<ComputerUseGrant>,
        includeSystemUi: Boolean,
        projectionResultCode: Int? = null,
        projectionData: Intent? = null,
    ): Result<Unit>

    fun stop(context: Context, reason: String = "user")

    fun resolveApproval(id: String, allowed: Boolean)

    /** Completes after all prior writes and returns true only once every audit file is gone. */
    suspend fun clearAudit(context: Context): Boolean

    fun updateConfiguration(context: Context, configuration: ComputerUseConfiguration)

    fun openAccessibilitySettings(context: Context)

    fun engineHost(): AndroidComputerUseHost?

    fun engineHost(ownerKey: String): AndroidComputerUseHost? = engineHost()

    fun activeEngineOwners(): Set<String> = emptySet()
}
