package com.lingxi.code.computeruse

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Base64
import android.view.View
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.lingxi.code.MainActivity
import com.lingxi.code.R
import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import com.lingxi.code.bindings.android.AndroidComputerUseHost
import com.lingxi.code.bindings.android.AndroidScreenshotFfi
import com.lingxi.code.settings.AudioConfigurationRepository
import com.lingxi.code.settings.settingsKey
import com.lingxi.code.voice.audio.AudioOperationException
import com.lingxi.code.voice.audio.DeviceAudioErrorKind
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.TimeoutCancellationException
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object ComputerUseFeatureProvider : ComputerUseFeature, AndroidComputerUseHost {
    private val engineOwners = ComputerUseOwnerRegistry()
    private const val APPROVAL_TIMEOUT_MS = 60_000L
    private const val SURFACE_VIOLATION = "检测到密码、支付、系统授权或无法完整检查的界面"
    private val ACCESSIBILITY_DISCONNECT_ERRORS = setOf(
        "无障碍服务已断开",
        "系统中断了无障碍服务",
        "无障碍服务断开，控制会话已停止",
    )

    private val session = ComputerUseSession(::hasInMemoryGrants)
    private val mutableState = session.state
    private val mutableConfiguration = MutableStateFlow(ComputerUseConfiguration())
    private val generation = AtomicLong(1)
    @Volatile private var snapshotWindowId: Int = -1
    private val sessionEpoch = session.epoch
    private val windowChanges = ComputerUseChanges()
    private val surfaceReviews = ComputerUseSurfaceReviews(
        scope = CoroutineScope(Dispatchers.Default),
        currentEpoch = sessionEpoch::get,
        reject = { epoch -> stopForSecurityViolation(SURFACE_VIOLATION, epoch) },
    )
    private val lastEventAt = AtomicLong(System.currentTimeMillis())
    private val lastInteractionAt = AtomicLong(System.currentTimeMillis())
    private val tokenKey = ByteArray(32).also(SecureRandom()::nextBytes)
    private val grantLock = Any()
    private val grants = linkedMapOf<String, ComputerUseGrant>()
    private val operationMutex = session.operationMutex

    @Volatile
    private var accessibility: LingXiAccessibilityService? = null

    @Volatile
    private var projectionCapture: MediaProjectionCapture? = null

    @Volatile
    private var applicationContext: Context? = null

    @Volatile
    private var emergencyStop: (() -> Unit)? = null

    @Volatile
    private var settingsStore: ComputerUseSettingsStore? = null

    @Volatile
    private var audioController: ComputerUseAudioController? = null

    @Volatile
    private var microphoneForegroundReady = false

    private val audit by lazy { ComputerUseAuditStore(checkNotNull(applicationContext)) }
    private val auditGate = ComputerUseAuditGate(::reportAuditFailure)

    override val available: Boolean = true
    override val state: StateFlow<ComputerUseUiState> = mutableState
    override val pendingApproval: StateFlow<ComputerUseApproval?> = session.approval
    override val configuration: StateFlow<ComputerUseConfiguration> = mutableConfiguration

    override fun attach(context: Context, onEmergencyStop: () -> Unit) {
        applicationContext = context.applicationContext
        if (settingsStore == null) {
            settingsStore = ComputerUseSettingsStore(context.applicationContext).also {
                mutableConfiguration.value = it.load()
            }
        }
        if (audioController == null) {
            audioController = ComputerUseAudioController(context.applicationContext)
        }
        emergencyStop = onEmergencyStop
        refreshServiceStatus()
    }

    override fun listLaunchableApps(context: Context): List<ComputerUseApp> {
        val launcherIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val inputMethod = Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
        // Most launchers do not declare CATEGORY_DEFAULT. Android package
        // visibility remains limited by Direct's MAIN/LAUNCHER manifest query.
        val apps = context.packageManager
            .queryIntentActivities(launcherIntent, 0)
            .asSequence()
            .filter { it.activityInfo.exported && it.activityInfo.enabled }
            .filterNot { ComputerUseSecurity.isConfiguredInputMethodPackage(it.activityInfo.packageName, inputMethod) }
            .filter { ComputerUseSecurity.isSelectableApp(it.activityInfo.packageName, context.packageName) }
            .distinctBy { it.activityInfo.packageName }
            .map { info ->
                ComputerUseApp(
                    packageName = info.activityInfo.packageName,
                    label = info.loadLabel(context.packageManager).toString(),
                )
            }
            .sortedBy { it.label.lowercase() }
            .toMutableList()
        apps.add(
            0,
            ComputerUseApp(
                packageName = SYSTEM_UI_PACKAGE,
                label = context.getString(R.string.settings_cu_system_ui),
                systemUi = true,
            ),
        )
        return apps
    }

    override fun mediaProjectionRequest(context: Context): Intent? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) return null
        return context.getSystemService(MediaProjectionManager::class.java)
            .createScreenCaptureIntent()
    }

    override fun start(
        context: Context,
        grants: List<ComputerUseGrant>,
        includeSystemUi: Boolean,
        projectionResultCode: Int?,
        projectionData: Intent?,
    ): Result<Unit> {
        val selected = grants.toList()
        val epoch = runCatching { session.beginStart() }.getOrElse { return Result.failure(it) }
        return startSession(context, selected, includeSystemUi, projectionResultCode, projectionData, epoch)
    }

    private fun startSession(
        context: Context,
        grants: List<ComputerUseGrant>,
        includeSystemUi: Boolean,
        projectionResultCode: Int?,
        projectionData: Intent?,
        epoch: Long,
    ): Result<Unit> = runCatching {
        attach(context, emergencyStop ?: {})
        check(accessibility != null) { "请先在系统设置中启用灵犀 Computer Use 无障碍服务" }
        check(grants.isNotEmpty()) { "至少选择一个允许控制的应用" }
        check(computerUseNotificationsEnabled(context)) {
            context.getString(R.string.settings_cu_notification_required)
        }
        check(ComputerUseSecurity.validGrants(grants, context.packageName, includeSystemUi)) {
            "请重新选择允许控制的应用和系统界面"
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            check(projectionResultCode != null && projectionData != null) {
                "Android 10 及以下需要一次屏幕捕获授权"
            }
        }
        check(sessionEpoch.get() == epoch) { "控制会话已停止" }
        val persistedSelections = grants.associate {
            it.packageName to it.tier
        }
        val configurationWithSelections = mutableConfiguration.value.copy(
            appSelections = persistedSelections,
        )
        settingsStore?.save(configurationWithSelections)
        val now = System.currentTimeMillis()
        val starting = ComputerUseUiState(
            serviceEnabled = true,
            sessionState = ComputerUseSessionState.Starting,
            captureMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                ComputerUseCaptureMode.Accessibility
            } else {
                ComputerUseCaptureMode.MediaProjection
            },
            grants = grants,
            sessionStartedAtMs = now,
            expiresAtMs = now + ComputerUseSessionService.MAX_SESSION_MS,
        )
        val intent = Intent(context, ComputerUseSessionService::class.java)
            .setAction(ComputerUseSessionService.ACTION_START)
            .putExtra(ComputerUseSessionService.EXTRA_SESSION_EPOCH, epoch)
        projectionResultCode?.let {
            intent.putExtra(ComputerUseSessionService.EXTRA_PROJECTION_RESULT_CODE, it)
        }
        projectionData?.let {
            intent.putExtra(ComputerUseSessionService.EXTRA_PROJECTION_DATA, it)
        }
        synchronized(session) {
            check(sessionEpoch.get() == epoch && accessibility != null) { "控制会话已停止" }
            synchronized(grantLock) {
                this.grants.clear()
                starting.grants.associateByTo(this.grants, ComputerUseGrant::packageName)
            }
            snapshotWindowId = -1
            generation.incrementAndGet()
            mutableConfiguration.value = configurationWithSelections
            lastInteractionAt.set(now)
            mutableState.value = starting
        }
        ContextCompat.startForegroundService(context, intent)
    }.onFailure { error ->
        synchronized(session) {
            if (sessionEpoch.get() != epoch) return@synchronized
            clearGrants()
            mutableState.value = ComputerUseUiState(
                serviceEnabled = accessibility != null,
                lastError = error.message,
            )
        }
    }

    override fun stop(context: Context, reason: String) {
        stopSession(context, reason, sessionEpoch.get())
    }

    private fun stopSession(
        context: Context,
        reason: String,
        epoch: Long,
        message: String? = if (reason == "user") null else stopReason(reason),
        start: ComputerUseServiceStart? = null,
    ) {
        if (!session.beginStop(epoch, message, start)) return
        try {
            signalComputerUseChange()
            runCatching { emergencyStop?.invoke() }
            runCatching { accessibility?.cancelPendingGestures() }
            runCatching { audioController?.stop() }
            if (reason != "service-destroyed") {
                runCatching {
                    context.applicationContext.stopService(Intent(context, ComputerUseSessionService::class.java))
                }.onFailure {
                    mutableState.update { state ->
                        state.copy(lastError = state.lastError ?: "控制授权已撤销，前台服务停止失败")
                    }
                }
            }
        } finally {
            finishStoppedState()
        }
    }

    override fun resolveApproval(id: String, allowed: Boolean) {
        session.resolve(id, allowed, System.currentTimeMillis())
    }

    override suspend fun clearAudit(context: Context): Boolean = try {
        if (applicationContext == null) applicationContext = context.applicationContext
        audit.clear()
    } catch (_: SecurityException) {
        // Access to filesDir can fail before the lazy store has been constructed.
        false
    }

    override fun updateConfiguration(
        context: Context,
        configuration: ComputerUseConfiguration,
    ) {
        attach(context, emergencyStop ?: {})
        val previous = mutableConfiguration.value
        val sanitized = configuration.copy(
            maxListenSeconds = configuration.maxListenSeconds.coerceIn(5, 60),
        )
        settingsStore?.save(sanitized)
        mutableConfiguration.value = sanitized
        if ((previous.listenEnabled && !sanitized.listenEnabled) ||
            (previous.speakEnabled && !sanitized.speakEnabled)
        ) {
            audioController?.stop()
        }
        if (
            previous.listenEnabled != sanitized.listenEnabled &&
            mutableState.value.sessionState in setOf(
                ComputerUseSessionState.Starting,
                ComputerUseSessionState.Active,
                ComputerUseSessionState.AwaitingApproval,
            )
        ) {
            val epoch = sessionEpoch.get()
            runCatching { ComputerUseSessionService.refreshForegroundTypes(context, epoch) }
                .onFailure { error ->
                    synchronized(session) {
                        if (epoch != sessionEpoch.get()) return@synchronized
                        microphoneForegroundReady = false
                        mutableState.update {
                            it.copy(lastError = error.message ?: "无法更新 Computer Use 麦克风前台服务状态")
                        }
                    }
                }
        }
    }

    override fun openAccessibilitySettings(context: Context) {
        context.startActivity(
            Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }

    override fun engineHost(): AndroidComputerUseHost = this

    override fun activeEngineOwners(): Set<String> = engineOwners.owners()

    override fun engineHost(ownerKey: String): AndroidComputerUseHost =
        OwnerScopedComputerUseHost(this, ownerKey, engineOwners)

    internal fun onAccessibilityConnected(service: LingXiAccessibilityService) {
        accessibility = service
        refreshServiceStatus()
    }

    internal fun onAccessibilityDisconnected(
        service: LingXiAccessibilityService,
        reason: String,
    ) {
        val epoch = sessionEpoch.get()
        if (accessibility !== service) return
        accessibility = null
        generation.incrementAndGet()
        applicationContext?.let { stopSession(it, "accessibility-disconnected", epoch, reason) }
        mutableState.update {
            if (accessibility == null) it.copy(serviceEnabled = false, lastError = reason) else it
        }
    }

    internal fun onAccessibilityEvent(service: LingXiAccessibilityService, event: AccessibilityEvent) {
        val epoch = sessionEpoch.get()
        surfaceReviews.begin(epoch)
        try {
            if (accessibility !== service) {
                accessibility = service
                refreshServiceStatus()
            }
            // A clock or notification updating another window must not expire a node.
            if (invalidatesComputerUseSnapshot(snapshotWindowId, event.windowId, event.eventType)) {
                generation.incrementAndGet()
                lastEventAt.set(System.currentTimeMillis())
                windowChanges.signal()
            }
            if (epoch != sessionEpoch.get() ||
                !ComputerUseSecurity.hasActiveAuthorization(mutableState.value.sessionState, hasInMemoryGrants())
            ) return

            val observed = event.packageName?.toString().orEmpty()
            if (observed == applicationContext?.packageName) return // Host confirmations and stop controls.
            if (ComputerUseSecurity.isHardBlockedPackage(observed)) {
                stopForSecurityViolation("控制目标切换到了受保护应用", epoch)
                return
            }
            val keyboard = observed.isNotBlank() && isCurrentInputMethodPackage(observed)
            if (!keyboard && observed.isNotBlank()) {
                val allowed = isPackageAllowed(observed)
                mutableState.update {
                    if (sessionEpoch.get() == epoch) it.copy(activePackage = observed.takeIf { allowed }) else it
                }
                if (!allowed) return // Transient OEM overlays remain non-controllable.
            }

            // Inspect event-local evidence before Android recycles it or another event can
            // supersede it. Decoration text is not evidence about the underlying target.
            if (event.isPassword ||
                (observed.isNotBlank() && observed != SYSTEM_UI_PACKAGE && unsafeComputerUseEvent(event))
            ) {
                stopForSecurityViolation(SURFACE_VIOLATION, epoch)
                return
            }
            if (keyboard || event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
                event.eventType == AccessibilityEvent.TYPE_WINDOWS_CHANGED ||
                event.eventType == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
            ) {
                queueSurfaceReview(service, epoch)
            }
        } catch (_: Exception) {
            stopForSecurityViolation(SURFACE_VIOLATION, epoch)
        } finally {
            surfaceReviews.end(epoch)
        }
    }

    internal fun onServiceStarting(start: ComputerUseServiceStart): Boolean = session.claim(start)

    internal fun ownsService(start: ComputerUseServiceStart): Boolean = session.owns(start)

    internal fun onServiceStarted(start: ComputerUseServiceStart, capture: MediaProjectionCapture?): Boolean =
        synchronized(session) {
            if (!session.owns(start) || mutableState.value.sessionState != ComputerUseSessionState.Starting) {
                return@synchronized false
            }
            projectionCapture = capture
            session.activate(start)
        }

    internal fun onServiceDestroyed(context: Context, start: ComputerUseServiceStart) {
        stopFromService(context, start, "service-destroyed")
    }

    internal fun stopFromService(
        context: Context,
        start: ComputerUseServiceStart,
        reason: String,
        message: String = stopReason(reason),
    ) {
        stopSession(context, reason, start.epoch, message, start)
    }

    private fun reportAuditFailure(epoch: Long, message: String) {
        synchronized(session) {
            if (epoch == sessionEpoch.get() &&
                ComputerUseSecurity.hasActiveAuthorization(mutableState.value.sessionState, hasInMemoryGrants())
            ) {
                mutableState.update { it.copy(lastError = message) }
            }
        }
    }

    internal fun hasInMemoryGrants(): Boolean = synchronized(grantLock) { grants.isNotEmpty() }

    internal fun isListenConfigured(): Boolean = mutableConfiguration.value.listenEnabled

    internal fun onForegroundTypesUpdated(start: ComputerUseServiceStart, microphoneReady: Boolean) {
        synchronized(session) {
            if (session.owns(start)) microphoneForegroundReady = microphoneReady
        }
    }

    internal fun lastInteractionMs(): Long = lastInteractionAt.get()

    override suspend fun statusJson(): String {
        refreshServiceStatus()
        val current = mutableState.value
        val activePackage = if (ComputerUseSecurity.hasActiveAuthorization(current.sessionState, hasInMemoryGrants())) {
            runCatching { currentPackage().takeIf(::isPackageAllowed) }.getOrNull()
        } else null
        val audioConfiguration = applicationContext
            ?.let { AudioConfigurationRepository(it).load().snapshot.configuration }
        return JSONObject()
            .put("service_enabled", current.serviceEnabled)
            .put("session_state", current.sessionState.name.toSnakeCase())
            .put("capture_mode", current.captureMode.name.toSnakeCase())
            .putNullable("active_package", activePackage)
            .put("display_width", displaySize().first)
            .put("display_height", displaySize().second)
            .putNullable(
                "remaining_ms",
                current.expiresAtMs?.minus(System.currentTimeMillis())?.coerceAtLeast(0),
            )
            .putNullable("detail", current.lastError)
            .put("audio_listen_enabled", mutableConfiguration.value.listenEnabled)
            .put("audio_microphone_foreground_ready", microphoneForegroundReady)
            .put("audio_speak_enabled", mutableConfiguration.value.speakEnabled)
            .putNullable(
                "audio_input_language",
                audioConfiguration?.language,
            )
            .putNullable(
                "audio_voice",
                audioConfiguration?.speech?.voice?.settingsKey(),
            )
            .put(
                "audio_speed",
                audioConfiguration?.rate ?: 1.0,
            )
            .toString()
    }

    override suspend fun requestAccessJson(requestJson: String): String {
        val epoch = sessionEpoch.get()
        requireActive(epoch)
        val request = JSONObject(requestJson)
        val requestedTier = request.optString("tier").toTier()
        val requested = request.optJSONArray("apps").orEmptyStrings()
        val includeSystemUi = request.optBoolean("include_system_ui", false)
        if (request.optBoolean("clipboard_read") || request.optBoolean("clipboard_write")) {
            throw AndroidComputerUseFfiException.Unsupported("Android 应用操作不提供剪贴板授权")
        }
        val current = synchronized(grantLock) { grants.toMap() }
        if (!current.coversRequest(requested, requestedTier, includeSystemUi)) {
            throw AndroidComputerUseFfiException.PermissionDenied(
                "请在灵犀 Computer Use 设置页由用户选择应用和权限等级",
            )
        }
        requireActiveState(epoch)
        return grantedAppsJson(current.values)
    }

    override suspend fun listGrantedAppsJson(): String {
        requireActive()
        return grantedAppsJson(currentGrants())
    }

    private suspend fun <T> withActiveOperation(
        dispatcher: CoroutineDispatcher? = null,
        block: suspend (Long) -> T,
    ): T = session.withActiveOperation(dispatcher, ::requireActive, block)

    override suspend fun screenshot(): AndroidScreenshotFfi = withActiveOperation { epoch ->
        val service = requireService()
        val target = checkedWindow(ComputerUseTier.Read, epoch = epoch)
        val capture = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                service.captureWithAccessibility(target)
            } else {
                projectionCapture?.capturePng(service, target)
                    ?: throw AndroidComputerUseFfiException.SessionInactive()
            }
        } catch (_: TimeoutCancellationException) {
            throw AndroidComputerUseFfiException.Timeout("截图超时")
        } catch (error: CancellationException) {
            throw error
        } catch (error: AndroidComputerUseFfiException) {
            throw error
        } catch (_: Exception) {
            throw AndroidComputerUseFfiException.ProtectedSurface("当前窗口无法安全截图")
        }
        requireActive(epoch)
        checkedWindow(ComputerUseTier.Read, target, epoch)
        touch()
        AndroidScreenshotFfi(
            width = capture.width.toUInt(),
            height = capture.height.toUInt(),
            pngBytes = capture.pngBytes,
        )
    }

    override suspend fun uiTreeJson(): String = withActiveOperation { epoch ->
        val snapshot = snapshot(epoch)
        snapshot.tree.encode(snapshot.nodes.map(NodeSnapshot::encoded))
    }

    override suspend fun findNodesJson(queryJson: String): String = withActiveOperation { epoch ->
        val query = JSONObject(queryJson)
        snapshot(epoch).nodes.asSequence()
            .filter { query.matches(it.json) }
            .take(query.optInt("limit", 20).coerceIn(1, 100))
            .joinToString(separator = ",", prefix = "[", postfix = "]", transform = NodeSnapshot::encoded)
    }

    override suspend fun inspectNodeJson(nodeId: String): String = withActiveOperation { epoch ->
        snapshot(epoch).nodes.firstOrNull { it.token == nodeId }?.encoded
            ?: throw AndroidComputerUseFfiException.StaleNode("节点已过期，请重新读取 ui_tree")
    }

    override suspend fun performJson(actionJson: String): String =
        withActiveOperation(Dispatchers.Default) { epoch ->
            val action = JSONObject(actionJson)
            if (action.optString("type") == "set_text") checkComputerUseText(action.getString("text"))
            performAction(action, epoch).toString()
        }

    override suspend fun waitForJson(conditionJson: String, timeoutMs: ULong): String {
        val epoch = sessionEpoch.get()
        val timeout = timeoutMs.coerceIn(1uL, 30_000uL).toLong()
        val condition = JSONObject(conditionJson)
        val type = condition.getString("type")
        val quiet = condition.optLong("quiet_ms", 500).coerceIn(50, 5_000)
        return try {
            withTimeout(timeout) {
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val version = windowChanges.version
                    var fallbackMs = 500L
                    val met = operationMutex.withLock {
                        requireActive(epoch)
                        when (type) {
                            "node_appears", "node_disappears" ->
                                nodeCondition(epoch, condition.getJSONObject("query"), type == "node_appears")
                            "activity" -> {
                                val expected = condition.getString("package_name")
                                requireTarget(expected, ComputerUseTier.Read)
                                if (!condition.isNull("activity_name")) {
                                    // Accessibility reports widget and dialog classes too.
                                    // A package match cannot establish an Activity match.
                                    throw AndroidComputerUseFfiException.Unsupported("仅支持按应用包名等待，请改用界面节点判断页面")
                                }
                                currentPackage() == expected
                            }
                            "idle" -> {
                                val remaining = quiet - (System.currentTimeMillis() - lastEventAt.get())
                                fallbackMs = minOf(fallbackMs, remaining.coerceAtLeast(1))
                                remaining <= 0
                            }
                            else -> throw AndroidComputerUseFfiException.Unsupported("未知等待条件")
                        }
                    }
                    if (met) {
                        val result = actionResult(true, "条件已满足").toString()
                        requireActive(epoch)
                        if (version == windowChanges.version) return@withTimeout result
                    }
                    // No lock during sleep. An event racing the scan wakes this immediately.
                    windowChanges.awaitAfter(version, fallbackMs)
                }
                @Suppress("UNREACHABLE_CODE")
                ""
            }
        } catch (_: TimeoutCancellationException) {
            currentCoroutineContext().ensureActive()
            throw AndroidComputerUseFfiException.Timeout("等待条件超时")
        }
    }

    override suspend fun listenJson(requestJson: String): String {
        val epoch = sessionEpoch.get()
        requireActive(epoch)
        auditGate.requireWritable(epoch)
        val config = mutableConfiguration.value
        if (!config.listenEnabled) {
            throw AndroidComputerUseFfiException.PermissionDenied(
                "请先在 Computer Use 设置中启用“允许听取环境语音”",
            )
        }
        val context = applicationContext
            ?: throw AndroidComputerUseFfiException.SessionInactive()
        if (
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            throw AndroidComputerUseFfiException.PermissionDenied(
                "麦克风权限未授予；请先在灵犀前台允许麦克风权限",
            )
        }
        if (!microphoneForegroundReady) {
            throw AndroidComputerUseFfiException.PermissionDenied(
                "麦克风前台服务尚未就绪；请在灵犀前台重新启用听取权限",
            )
        }
        val request = JSONObject(requestJson)
        val voiceConfig = AudioConfigurationRepository(context).load().snapshot.configuration
        val language = request.optString("language")
            .takeIf { it.isNotBlank() && it != "null" }
            ?: voiceConfig.language.takeUnless { it.equals("auto", ignoreCase = true) }
        val timeoutMs = request.optLong(
            "timeout_ms",
            config.maxListenSeconds * 1_000L,
        ).coerceIn(1_000L, config.maxListenSeconds * 1_000L)
        return try {
            val result = requireNotNull(audioController) {
                "Computer Use audio controller is unavailable"
            }.listen(requireComputerUseAudioOwner(), language, timeoutMs)
            requireActive(epoch)
            if (!mutableConfiguration.value.listenEnabled) {
                throw AndroidComputerUseFfiException.PermissionDenied("音频授权已撤销")
            }
            touch()
            auditGate.write(epoch) {
                audit.append("device_audio", "listen", ComputerUseRisk.Normal, "session-setting", "completed")
            }
            requireActive(epoch)
            JSONObject()
                .put("text", result.text)
                .putNullable("language", result.language)
                .putNullable("confidence", result.confidence)
                .put("duration_ms", result.durationMs)
                .toString()
        } catch (_: TimeoutCancellationException) {
            throw AndroidComputerUseFfiException.Timeout("语音听取超时")
        } catch (error: CancellationException) {
            throw error
        } catch (error: AndroidComputerUseFfiException) {
            throw error
        } catch (error: AudioOperationException) {
            throw error.toComputerUseAudioFfiException()
        } catch (error: Throwable) {
            throw AndroidComputerUseFfiException.Other(
                error.message ?: "语音听取失败",
            )
        }
    }

    override suspend fun speakJson(requestJson: String): String {
        val epoch = sessionEpoch.get()
        requireActive(epoch)
        auditGate.requireWritable(epoch)
        if (!mutableConfiguration.value.speakEnabled) {
            throw AndroidComputerUseFfiException.PermissionDenied(
                "请先在 Computer Use 设置中启用“允许语音播报”",
            )
        }
        val context = applicationContext
            ?: throw AndroidComputerUseFfiException.SessionInactive()
        val request = JSONObject(requestJson)
        val text = request.optString("text")
        if (text.isBlank() || text.length > 4_000) {
            throw AndroidComputerUseFfiException.Other("语音播报文本长度必须为 1–4000 字符")
        }
        val voiceConfig = AudioConfigurationRepository(context).load().snapshot.configuration
        val voice = request.optString("voice")
            .takeIf { it.isNotBlank() && it != "null" }
            ?: voiceConfig.speech.voice?.settingsKey()
        val speed = if (request.has("speed") && !request.isNull("speed")) {
            request.optDouble("speed", voiceConfig.rate).toFloat()
        } else {
            voiceConfig.rate.toFloat()
        }.coerceIn(0.5f, 2.0f)
        return try {
            val result = requireNotNull(audioController) {
                "Computer Use audio controller is unavailable"
            }.speak(requireComputerUseAudioOwner(), text, voice, speed)
            requireActive(epoch)
            if (!mutableConfiguration.value.speakEnabled) {
                throw AndroidComputerUseFfiException.PermissionDenied("音频授权已撤销")
            }
            touch()
            auditGate.write(epoch) {
                audit.append("device_audio", "speak", ComputerUseRisk.Normal, "session-setting", "completed")
            }
            requireActive(epoch)
            JSONObject()
                .put("completed", result.completed)
                .put("duration_ms", result.durationMs)
                .toString()
        } catch (_: TimeoutCancellationException) {
            throw AndroidComputerUseFfiException.Timeout("语音播报超时")
        } catch (error: CancellationException) {
            throw error
        } catch (error: AndroidComputerUseFfiException) {
            throw error
        } catch (error: AudioOperationException) {
            throw error.toComputerUseAudioFfiException()
        } catch (error: Throwable) {
            throw AndroidComputerUseFfiException.Other(
                error.message ?: "语音播报失败",
            )
        }
    }

    override suspend fun stopAudio() {
        requireActive()
        try {
            audioController?.stopAndWait(requireComputerUseAudioOwner())
        } catch (error: CancellationException) {
            throw error
        } catch (error: AndroidComputerUseFfiException) {
            throw error
        } catch (error: AudioOperationException) {
            throw error.toComputerUseAudioFfiException()
        } catch (error: Throwable) {
            throw AndroidComputerUseFfiException.Other(error.message ?: "音频停止失败")
        }
    }

    override suspend fun stop() {
        val context = applicationContext
            ?: throw AndroidComputerUseFfiException.SessionInactive()
        stop(context, "tool-stop")
    }

    private suspend fun performAction(action: JSONObject, epoch: Long): JSONObject {
        requireActive(epoch)
        auditGate.requireWritable(epoch)
        val actionType = action.getString("type")
        val requiredTier = ComputerUseSecurity.requiredTier(actionType)
        val targetPackage = when {
            actionType == "open_app" -> action.getString("package_name")
            actionType == "global" && action.optString("action") in SYSTEM_UI_GLOBAL_ACTIONS ->
                SYSTEM_UI_PACKAGE
            else -> currentPackage()
        }
        requireTarget(targetPackage, requiredTier)
        val originalPackage = currentPackage()
        val needsWindow = actionType != "open_app" &&
            !(actionType == "global" && action.optString("action") in SYSTEM_UI_GLOBAL_ACTIONS)
        val currentSnapshot = if (needsWindow) snapshot(epoch) else null
        val target = currentSnapshot?.target
        if (target != null && target.packageName != targetPackage) {
            throw AndroidComputerUseFfiException.StaleNode("目标应用已变化，请重新读取界面")
        }
        val nodes = currentSnapshot?.nodes.orEmpty()
        val nodeSnapshot = ComputerUseSecurity.actionTarget(
            action,
            byId = { id -> nodes.firstOrNull { it.token == id } },
            fallback = {
                if (actionType in setOf("enter", "set_text", "clear_text")) {
                    nodes.singleOrNull { it.focused && it.json.optBoolean("editable") }
                } else {
                    action.coordinateTarget(nodes)
                }
            },
        )
        if (actionType in setOf("enter", "set_text", "clear_text") && nodeSnapshot == null) {
            throw AndroidComputerUseFfiException.StaleNode("请先聚焦输入框或指定当前的节点")
        }
        val summary = buildString {
            append(nodeSnapshot?.summary.orEmpty())
            append(' ')
            append(action.optString("package_name"))
        }
        val semanticsReliable = nodeSnapshot != null &&
            ComputerUseSecurity.hasActionLabel(action, nodeSnapshot.json)
        if (actionType == "swipe" && !ComputerUseSecurity.isDistinctSwipe(
                action, android.view.ViewConfiguration.get(checkNotNull(applicationContext)).scaledTouchSlop,
            )
        ) {
            throw AndroidComputerUseFfiException.Unsupported("滑动距离过短，请使用点击操作")
        }
        val risk = ComputerUseSecurity.riskFor(
            actionType,
            summary,
            semanticsReliable = semanticsReliable,
        )
        val (success, detail) = auditGate.track(epoch, record = { receipt ->
            audit.append(targetPackage, actionType, risk, receipt.confirmation, receipt.result)
        }) { receipt ->
            if (risk == ComputerUseRisk.Blocked) {
                receipt.confirmation = "not-allowed"
                receipt.result = "blocked"
                throw AndroidComputerUseFfiException.ProtectedSurface("该操作位于不可解除禁止的安全界面")
            }
            var executableNode = nodeSnapshot
            if (risk == ComputerUseRisk.ConfirmEveryTime) {
                receipt.confirmation = "pending"
                val allowed = awaitHighRiskApproval(targetPackage, actionType, summary, epoch)
                receipt.confirmation = if (allowed) "allowed" else "denied"
                if (!allowed) {
                    receipt.result = "blocked"
                    throw AndroidComputerUseFfiException.PermissionDenied("用户未确认高风险操作")
                }
                requireActive(epoch)
                auditGate.requireWritable(epoch)
                if (target != null) {
                    restoreTargetPackage(target, requiredTier, epoch, receipt)
                    val refreshed = snapshot(epoch, expected = target)
                    ComputerUseSecurity.requireSameTarget(target, refreshed.target)
                    executableNode = rebindApprovedNode(action, nodeSnapshot, refreshed.nodes)
                }
            }
            requireActive(epoch)
            requireTarget(targetPackage, requiredTier)
            val checkedGeneration = generation.get()
            if (target != null) checkedWindow(requiredTier, target, epoch)
            val executed = executeAction(action, executableNode, target, epoch, receipt, checkedGeneration)
            val outcome = receipt.complete(executed)
            val afterPackage = currentPackage()
            if (
                actionType != "open_app" &&
                afterPackage != originalPackage &&
                afterPackage != applicationContext?.packageName
            ) {
                when (
                    ComputerUseSecurity.observedPackagePolicy(
                        packageName = afterPackage,
                        isAllowed = isPackageAllowed(afterPackage),
                    )
                ) {
                    ComputerUseObservedPackagePolicy.StopSession -> {
                        receipt.protectedTarget { stopForSecurityViolation("操作后跳入受保护应用", epoch) }
                        throw AndroidComputerUseFfiException.ProtectedSurface("操作后跳入受保护应用")
                    }
                    ComputerUseObservedPackagePolicy.BlockActions -> {
                        receipt.result = "target-changed"
                        throw AndroidComputerUseFfiException.TargetNotAllowed("操作后跳入未授权应用")
                    }
                    ComputerUseObservedPackagePolicy.Allowed -> Unit
                }
            }
            touch()
            executed to outcome
        }
        return actionResult(success, auditGate.warning(epoch)?.let { "$detail。$it" } ?: detail)
    }

    private suspend fun executeAction(
        action: JSONObject,
        nodeSnapshot: NodeSnapshot?,
        target: ComputerUseWindowTarget?,
        epoch: Long,
        receipt: ComputerUseActionReceipt,
        checkedGeneration: Long,
    ): Boolean {
        requireActive(epoch)
        val service = requireService()
        val type = action.getString("type")
        val node = nodeSnapshot?.let { resolveNode(it.ref) }
        return try {
            if (node != null) {
                ComputerUseSecurity.requireSameTarget(checkNotNull(target), service.windowTarget(node))
                if (node.visibleBounds(displaySize()) == null) {
                    throw AndroidComputerUseFfiException.StaleNode("节点不再可见，请重新读取界面")
                }
                if (ComputerUseSecurity.isSensitiveNode(node)) {
                    throw AndroidComputerUseFfiException.ProtectedSurface("无法操作敏感控件")
                }
                if (type == "tap" || type == "long_press") {
                    val (x, y) = coordinates(action, node)
                    service.requireTouchable(target, x, y)
                }
            }
            requireActive(epoch)
            auditGate.requireWritable(epoch)
            currentCoroutineContext().ensureActive()
            // Surface review can suspend even after the node has been resolved.
            if (target != null && (nodeSnapshot?.ref?.generation ?: checkedGeneration) != generation.get()) {
                throw AndroidComputerUseFfiException.StaleNode("窗口内容已变化，请重新读取界面")
            }
            if (type != "open_app") receipt.dispatched()
            when (type) {
                "tap", "long_press" -> {
                    val longPress = type == "long_press"
                    if (!action.isNull("node_id")) {
                        // A failed semantic action must not become a blind tap
                        // on a different control underneath the node.
                        checkNotNull(node).performAction(
                            if (longPress) AccessibilityNodeInfo.ACTION_LONG_CLICK
                            else AccessibilityNodeInfo.ACTION_CLICK,
                        )
                    } else {
                        val (x, y) = coordinates(action, node)
                        val duration = if (longPress) action.optLong("duration_ms", 600) else 50L
                        service.tap(x, y, duration, checkNotNull(target))
                    }
                }
                "set_text" -> setEditableText(node, action.getString("text"))
                "clear_text" -> setEditableText(node, "")
                "global" -> performGlobal(service, action.getString("action"))
                "enter" -> performImeEnter(node)
                "direction" -> performDirection(service, action.getString("direction"), checkNotNull(target))
                "scroll" -> performScroll(service, action, node, checkNotNull(target), epoch, receipt)
                "swipe" -> service.swipe(
                    action.getDouble("start_x").toFloat(),
                    action.getDouble("start_y").toFloat(),
                    action.getDouble("end_x").toFloat(),
                    action.getDouble("end_y").toFloat(),
                    action.optLong("duration_ms", 350),
                    checkNotNull(target),
                )
                "pinch" -> service.pinch(
                    action.getDouble("center_x").toFloat(),
                    action.getDouble("center_y").toFloat(),
                    action.getDouble("scale").toFloat(),
                    action.optLong("duration_ms", 500),
                    checkNotNull(target),
                )
                "open_app" -> openAllowedApp(action.getString("package_name"), ComputerUseTier.Full, epoch, receipt)
                else -> throw AndroidComputerUseFfiException.Unsupported("不支持的动作 $type")
            }
        } finally {
            node?.recycle()
        }
    }

    private fun setEditableText(node: AccessibilityNodeInfo?, text: String): Boolean {
        if (node == null || !node.isEditable) return false
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun performGlobal(service: LingXiAccessibilityService, action: String): Boolean {
        val global = when (action) {
            "back" -> AccessibilityService.GLOBAL_ACTION_BACK
            "home" -> AccessibilityService.GLOBAL_ACTION_HOME
            "recents" -> AccessibilityService.GLOBAL_ACTION_RECENTS
            "notifications" -> AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS
            "quick_settings" -> AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS
            else -> throw AndroidComputerUseFfiException.Unsupported("不支持的全局按键")
        }
        return service.performGlobalAction(global)
    }

    private fun performImeEnter(node: AccessibilityNodeInfo?): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            throw AndroidComputerUseFfiException.Unsupported(
                "Android 11 以下无法通过无障碍 API 可靠执行 Enter",
            )
        }
        val imeEnter = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER
        if (node == null || node.actionList.none { it.id == imeEnter.id }) {
            throw AndroidComputerUseFfiException.Unsupported("当前输入框没有暴露 IME Enter 动作")
        }
        return node.performAction(imeEnter.id)
    }

    private fun performDirection(
        service: LingXiAccessibilityService,
        direction: String,
        window: ComputerUseWindowTarget,
    ): Boolean {
        val root = service.activeRoot() ?: return false
        return try {
            ComputerUseSecurity.requireSameTarget(window, service.windowTarget(root))
            val focusDirection = when (direction) {
                "up" -> View.FOCUS_UP
                "down" -> View.FOCUS_DOWN
                "left" -> View.FOCUS_LEFT
                "right" -> View.FOCUS_RIGHT
                else -> throw AndroidComputerUseFfiException.Unsupported("不支持的方向键")
            }
            val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return false
            try {
                val target = focused.focusSearch(focusDirection) ?: return false
                try {
                    ComputerUseSecurity.requireSameTarget(window, service.windowTarget(target))
                    target.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                } finally {
                    target.recycle()
                }
            } finally {
                focused.recycle()
            }
        } finally {
            root.recycle()
        }
    }

    private suspend fun performScroll(
        service: LingXiAccessibilityService,
        action: JSONObject,
        node: AccessibilityNodeInfo?,
        window: ComputerUseWindowTarget,
        epoch: Long,
        receipt: ComputerUseActionReceipt,
    ): Boolean {
        val direction = action.optString("direction", "down")
        if (!action.isNull("node_id") && node?.isScrollable != true) return false
        val target = node?.takeIf { it.isScrollable } ?: findScrollable()
        if (target != null) {
            return try {
                ComputerUseSecurity.requireSameTarget(window, service.windowTarget(target))
                val actionCode = if (direction in setOf("down", "right")) {
                    AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                } else {
                    AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                }
                receipt.performScrollSteps(action.optInt("amount", 1)) {
                    requireActive(epoch)
                    auditGate.requireWritable(epoch)
                    currentCoroutineContext().ensureActive()
                    currentWindow() == window && target.performAction(actionCode)
                }
            } finally {
                if (target !== node) target.recycle()
            }
        }
        val (width, height) = displaySize()
        val x = action.optDouble("x", width / 2.0).toFloat()
        val y = action.optDouble("y", height / 2.0).toFloat()
        val (endX, endY) = when (direction) {
            "left" -> x + width * 0.35f to y
            "right" -> x - width * 0.35f to y
            "up" -> x to y + height * 0.35f
            "down" -> x to y - height * 0.35f
            else -> throw AndroidComputerUseFfiException.Unsupported("未知滚动方向")
        }
        return service.swipe(x, y, endX, endY, 350, window)
    }

    private suspend fun openAllowedApp(
        packageName: String,
        tier: ComputerUseTier,
        epoch: Long,
        receipt: ComputerUseActionReceipt,
        restoring: ComputerUseWindowTarget? = null,
    ): Boolean {
        requireActive(epoch)
        requireTarget(packageName, tier)
        val context = checkNotNull(applicationContext)
        val intent = context.packageManager.getLaunchIntentForPackage(packageName)
            ?: throw AndroidComputerUseFfiException.Unsupported("应用不可启动")
        requireActive(epoch)
        auditGate.requireWritable(epoch)
        currentCoroutineContext().ensureActive()
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        if (restoring != null) receipt.result = "restore-unconfirmed" else receipt.dispatched()
        try {
            withTimeout(5_000) {
                while (true) {
                    requireActive(epoch)
                    val foregroundPackage = currentPackage()
                    if (
                        foregroundPackage == packageName ||
                        isSystemUi(foregroundPackage, packageName)
                    ) {
                        break
                    }
                    if (foregroundPackage.isNotBlank() && foregroundPackage != context.packageName) {
                        when (
                            ComputerUseSecurity.observedPackagePolicy(
                                packageName = foregroundPackage,
                                isAllowed = isPackageAllowed(foregroundPackage),
                            )
                        ) {
                            ComputerUseObservedPackagePolicy.StopSession -> {
                                receipt.protectedTarget {
                                    stopForSecurityViolation("启动 $packageName 时跳入受保护应用", epoch)
                                }
                                throw AndroidComputerUseFfiException.ProtectedSurface(
                                    "目标切换到了受保护应用",
                                )
                            }
                            // OEM overlays can briefly own the active window while
                            // the selected app is launching. Keep waiting, but every
                            // action remains blocked until the selected app is active.
                            ComputerUseObservedPackagePolicy.BlockActions,
                            ComputerUseObservedPackagePolicy.Allowed,
                            -> Unit
                        }
                    }
                    delay(50)
                }
            }
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            currentCoroutineContext().ensureActive()
            val foregroundPackage = currentPackage()
            if (
                foregroundPackage.isNotBlank() &&
                foregroundPackage != context.packageName &&
                !isPackageAllowed(foregroundPackage)
            ) {
                throw AndroidComputerUseFfiException.TargetNotAllowed("已发出启动请求，前台应用未授权")
            }
            throw AndroidComputerUseFfiException.Timeout("已发出启动请求，等待 $packageName 进入前台超时，请先查看界面确认结果")
        }
        val foreground = checkedWindow(tier, restoring, epoch).packageName
        if (foreground != packageName && !isSystemUi(foreground, packageName)) {
            throw AndroidComputerUseFfiException.TargetNotAllowed("已发出启动请求，目标应用已切换，请先查看界面确认结果")
        }
        return true
    }

    private suspend fun awaitHighRiskApproval(
        packageName: String,
        action: String,
        summary: String,
        epoch: Long,
    ): Boolean {
        val context = checkNotNull(applicationContext)
        val id = UUID.randomUUID().toString()
        val approval = ComputerUseApproval(
            id = id,
            targetPackage = packageName,
            action = action,
            summary = safeApprovalSummary(action, summary),
            expiresAtMs = System.currentTimeMillis() + APPROVAL_TIMEOUT_MS,
        )
        return try {
            session.awaitApproval(epoch, approval, APPROVAL_TIMEOUT_MS) {
                postApprovalNotification(context, id)
            }
        } finally {
            runCatching { NotificationManagerCompat.from(context).cancel(id, APPROVAL_NOTIFICATION_ID) }
        }
    }

    private fun postApprovalNotification(context: Context, id: String) {
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val notificationManager = NotificationManagerCompat.from(context)
        if (!notificationManager.areNotificationsEnabled()) return
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pending = android.app.PendingIntent.getActivity(
            context,
            77,
            intent,
            android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, COMPUTER_USE_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher_foreground)
            .setContentTitle(context.getString(R.string.computeruse_approval_title))
            .setContentText(context.getString(R.string.settings_title_computer_use))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
        try {
            notificationManager.notify(id, APPROVAL_NOTIFICATION_ID, notification)
        } catch (_: SecurityException) {
            // Permission can be revoked between the check and notify call.
        }
    }

    private suspend fun restoreTargetPackage(
        target: ComputerUseWindowTarget,
        tier: ComputerUseTier,
        epoch: Long,
        receipt: ComputerUseActionReceipt,
    ) {
        val packageName = target.packageName
        if (currentPackage() == packageName) return
        if (packageName != SYSTEM_UI_PACKAGE) {
            // Returning from a one-shot confirmation only restores the exact
            // previously focused target. Independent open_app still needs Full.
            openAllowedApp(packageName, tier, epoch, receipt, restoring = target)
        } else {
            restoreSystemUi(target, tier, epoch, receipt)
        }
        receipt.result = "restored-not-dispatched"
        // Android can report the correct foreground window while still animating
        // its bounds. Wait before taking the single snapshot used to rebind.
        val settled = windowChanges.awaitApprovalWindowIdle {
            requireActiveState(epoch)
            val service = requireService()
            val root = service.activeRoot() ?: throw AndroidComputerUseFfiException.StaleNode("目标窗口已关闭")
            try {
                ComputerUseSecurity.requireSameTarget(target, service.windowTarget(root))
            } finally {
                root.recycle()
            }
        }
        if (!settled) throw AndroidComputerUseFfiException.StaleNode("确认后界面未稳定，请重新读取界面")
        requireActive(epoch)
    }

    private suspend fun restoreSystemUi(
        target: ComputerUseWindowTarget,
        tier: ComputerUseTier,
        epoch: Long,
        receipt: ComputerUseActionReceipt,
    ) {
        requireActive(epoch)
        auditGate.requireWritable(epoch)
        currentCoroutineContext().ensureActive()
        requireService().performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME)
        receipt.result = "restore-unconfirmed"
        try {
            withTimeout(5_000) {
                while (!isSystemUi(currentPackage(), target.packageName)) {
                    requireActive(epoch)
                    delay(50)
                }
            }
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            currentCoroutineContext().ensureActive()
            throw AndroidComputerUseFfiException.Timeout("等待系统界面进入前台超时")
        }
        checkedWindow(tier, target, epoch)
    }

    // Null means a child vanished during layout. Retry the whole observation on the
    // same target. Never return a partial set of nodes or switch authorized windows.
    private suspend fun <T : Any> readWindow(
        epoch: Long,
        tier: ComputerUseTier = ComputerUseTier.Read,
        expected: ComputerUseWindowTarget? = null,
        observing: Boolean = true,
        read: (AccessibilityNodeInfo, ComputerUseWindowTarget, Long) -> T?,
    ): T {
        var original = expected
        repeat(2) { attempt ->
            if (attempt > 0) {
                delay(40)
                requireActive(epoch)
            }
            // The caller already checked notifications under the operation lock.
            requireActiveState(epoch)
            val service = requireService()
            val version = generation.get()
            val root = service.activeRoot()
                ?: throw AndroidComputerUseFfiException.Other("当前窗口没有可访问的 UI 树")
            val target: ComputerUseWindowTarget
            val result = try {
                target = service.windowTarget(root)
                original?.let { ComputerUseSecurity.requireSameTarget(it, target) }
                original = target
                requireTarget(target.packageName, tier)
                if (observing) snapshotWindowId = target.windowId
                read(root, target, version)
            } finally {
                root.recycle()
            } ?: return@repeat
            requireActiveState(epoch)
            if (observing) {
                val latest = service.activeRoot() ?: throw AndroidComputerUseFfiException.StaleNode("窗口已关闭")
                try {
                    ComputerUseSecurity.requireSameTarget(target, service.windowTarget(latest))
                } finally {
                    latest.recycle()
                }
                touch()
            }
            return result
        }
        stopForSecurityViolation(SURFACE_VIOLATION, epoch)
        throw AndroidComputerUseFfiException.ProtectedSurface(SURFACE_VIOLATION)
    }

    private suspend fun nodeCondition(epoch: Long, query: JSONObject, appears: Boolean): Boolean =
        readWindow(epoch) { root, target, _ ->
            val display = displaySize()
            val match = ComputerUseNodeWait(target, query) { it.visibleBounds(display) != null }
            val complete = checkSafeSurface(root, target.packageName, epoch) { node, _, _ -> match.observe(node) }
            if (complete) match.satisfied(appears) else null
        }

    private suspend fun snapshot(
        epoch: Long,
        expected: ComputerUseWindowTarget? = null,
    ): TreeSnapshot = readWindow(epoch, expected = expected) { root, target, currentGeneration ->
        val tree = ComputerUseTree(target, currentGeneration, System.currentTimeMillis())
        val nodes = mutableListOf<NodeSnapshot>()
        val display = displaySize()
        val parents = arrayOfNulls<String>(COMPUTER_USE_MAX_DEPTH + 2)
        val complete = checkSafeSurface(root, target.packageName, epoch) { node, depth, path ->
            if (!tree.visit(node.belongsTo(target))) return@checkSafeSurface false
            val bounds = node.visibleBounds(display)
            if (bounds == null) {
                // Visible virtual children retain their real path and nearest exposed ancestor.
                parents[depth + 1] = parents[depth]
                return@checkSafeSurface true
            }
            val ref = NodeRef(currentGeneration, target.windowId, path.copyOf(depth))
            val token = encodeNodeRef(ref)
            // Only nodes that passed the complete per-node sensitivity check reach the visitor.
            val item = JSONObject()
                .put("node_id", token)
                .putNullable("parent_id", parents[depth])
                .put("package_name", node.packageName?.toString().orEmpty())
                .putMatchFields(node)
                .put(
                    "bounds",
                    JSONObject()
                        .put("left", bounds.left)
                        .put("top", bounds.top)
                        .put("right", bounds.right)
                        .put("bottom", bounds.bottom),
                )
                .put("long_clickable", node.isLongClickable)
                .put("scrollable", node.isScrollable)
                .put("selected", node.isSelected)
                .putNullable("checked", if (node.isCheckable) node.isChecked else null)
                .put("password", node.isPassword)
            val encoded = item.toString()
            if (!tree.append(encoded)) return@checkSafeSurface false
            nodes += NodeSnapshot(
                focused = node.isFocused,
                token = token,
                ref = ref,
                json = item,
                encoded = encoded,
                summary = listOfNotNull(
                    node.text?.toString(),
                    node.contentDescription?.toString(),
                    node.viewIdResourceName,
                ).joinToString(" "),
            )
            parents[depth + 1] = token
            true
        }
        if (complete) TreeSnapshot(tree, nodes, target) else null
    }

    private fun resolveNode(ref: NodeRef): AccessibilityNodeInfo {
        if (ref.generation != generation.get()) {
            throw AndroidComputerUseFfiException.StaleNode("窗口内容已变化")
        }
        var node = requireService().activeRoot() ?: throw AndroidComputerUseFfiException.StaleNode("窗口已关闭")
        if (node.windowId != ref.windowId) {
            node.recycle()
            throw AndroidComputerUseFfiException.StaleNode("窗口已变化")
        }
        for (index in ref.path) {
            val child = node.getChild(index)
            node.recycle()
            node = child ?: throw AndroidComputerUseFfiException.StaleNode("节点已失效")
        }
        return node
    }

    private fun findScrollable(): AccessibilityNodeInfo? {
        val root = requireService().activeRoot() ?: return null
        val queue = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>()
        queue.add(root to 0)
        val display = displaySize()
        var childReads = 0
        var nodes = 1
        try {
            while (queue.isNotEmpty()) {
                val (node, depth) = queue.first()
                if (node.isScrollable && node.visibleBounds(display) != null) {
                    queue.removeFirst()
                    return node // The caller owns the selected node.
                }
                for (index in 0 until node.childCount) {
                    if (depth >= COMPUTER_USE_MAX_DEPTH || nodes >= MAX_SECURITY_NODES ||
                        ++childReads > MAX_SECURITY_CHILD_READS
                    ) throw AndroidComputerUseFfiException.ProtectedSurface(SURFACE_VIOLATION)
                    val child = node.getChild(index) ?: continue
                    nodes++
                    queue.add(child to (depth + 1))
                }
                queue.removeFirst()
                node.recycle()
            }
            return null
        } finally {
            queue.forEach { (node, _) -> node.recycle() }
        }
    }

    private fun coordinates(
        action: JSONObject,
        node: AccessibilityNodeInfo?,
    ): Pair<Float, Float> {
        if (action.isNull("node_id") && !action.isNull("x") && !action.isNull("y")) {
            return action.getDouble("x").toFloat() to action.getDouble("y").toFloat()
        }
        val target = node
            ?: throw AndroidComputerUseFfiException.Other("动作缺少节点或坐标")
        val bounds = target.visibleBounds(displaySize())
            ?: throw AndroidComputerUseFfiException.StaleNode("节点不再可见，请重新读取界面")
        return bounds.exactCenterX() to bounds.exactCenterY()
    }

    private fun requireActiveState(epoch: Long = sessionEpoch.get()) = session.requireActiveState(epoch)

    private suspend fun requireActive(epoch: Long = sessionEpoch.get()) {
        requireActiveState(epoch)
        val context = applicationContext ?: throw AndroidComputerUseFfiException.SessionInactive()
        if (!computerUseNotificationsEnabled(context)) {
            val message = context.getString(R.string.settings_cu_notification_required)
            stopSession(context, "service-error", epoch, message)
            throw AndroidComputerUseFfiException.PermissionDenied(message)
        }
        requireService()
        requireSurfaceReviewed(epoch)
        requireActiveState(epoch)
    }

    private fun requireService(): LingXiAccessibilityService =
        accessibility ?: throw AndroidComputerUseFfiException.ServiceDisabled()

    private fun requireTarget(packageName: String, tier: ComputerUseTier) {
        if (packageName.isBlank() || packageName == applicationContext?.packageName ||
            ComputerUseSecurity.isHardBlockedPackage(packageName) || isCurrentInputMethodPackage(packageName)
        ) {
            throw AndroidComputerUseFfiException.ProtectedSurface("不可控制灵犀授权、密钥或系统安全页面")
        }
        val grant = grantForPackage(packageName)
            ?: throw AndroidComputerUseFfiException.TargetNotAllowed("目标应用未授权")
        if (grant.tier.ordinal < tier.ordinal) {
            throw AndroidComputerUseFfiException.TierInsufficient(
                "$packageName 需要 ${tier.name} 权限",
            )
        }
    }

    private fun isPackageAllowed(packageName: String) = grantForPackage(packageName) != null

    private fun grantForPackage(packageName: String): ComputerUseGrant? {
        val epoch = sessionEpoch.get()
        synchronized(grantLock) {
            grants[packageName]?.let { return it }
            if (SYSTEM_UI_PACKAGE !in grants) return null
        }
        // Resolving the current launcher may call PackageManager over Binder.
        // Never hold up stop/revoke, or reuse an identity across sessions.
        if (!isSystemSurfacePackage(packageName)) return null
        return synchronized(grantLock) {
            if (sessionEpoch.get() == epoch) grants[SYSTEM_UI_PACKAGE] else null
        }
    }

    private fun isCurrentInputMethodPackage(packageName: String): Boolean {
        val context = applicationContext ?: return false
        val configuredInputMethod = Settings.Secure.getString(
            context.contentResolver,
            Settings.Secure.DEFAULT_INPUT_METHOD,
        )
        return ComputerUseSecurity.isConfiguredInputMethodPackage(
            packageName,
            configuredInputMethod,
        )
    }

    private fun currentPackage(): String = currentWindow()?.packageName.orEmpty()

    private fun currentWindow(): ComputerUseWindowTarget? {
        val service = requireService()
        val root = service.activeRoot() ?: return null
        return try {
            service.windowTarget(root)
        } finally {
            root.recycle()
        }
    }

    private fun currentGrants(): List<ComputerUseGrant> = synchronized(grantLock) {
        grants.values.toList()
    }

    private fun clearGrants() = synchronized(grantLock) {
        grants.clear()
    }

    private fun refreshServiceStatus() {
        mutableState.update { current ->
            val serviceEnabled = accessibility != null
            current.copy(
                serviceEnabled = serviceEnabled,
                lastError = current.lastError.takeUnless {
                    serviceEnabled && it in ACCESSIBILITY_DISCONNECT_ERRORS
                },
            )
        }
    }

    private fun finishStoppedState() = synchronized(session) {
        snapshotWindowId = -1
        generation.incrementAndGet()
        microphoneForegroundReady = false
        clearGrants()
        projectionCapture = null
        session.finishStop(accessibility != null)
    }

    private fun stopReason(reason: String): String = when (reason) {
        "screen-locked" -> "设备锁屏，控制会话已停止"
        "idle-timeout" -> "30 分钟无操作，控制会话已停止"
        "maximum-duration" -> "控制会话已达到 2 小时上限"
        "accessibility-disconnected" -> "无障碍服务断开，控制会话已停止"
        "media-projection-stopped" -> "屏幕捕获授权已结束"
        "service-destroyed" -> "控制服务已结束"
        "service-error" -> mutableState.value.lastError ?: "控制服务启动失败"
        else -> "Computer Use 已停止"
    }

    private fun touch() {
        lastInteractionAt.set(System.currentTimeMillis())
    }

    private fun grantedAppsJson(items: Collection<ComputerUseGrant>): String = JSONArray(
        items.map { grant ->
            JSONObject()
                .put("package_name", grant.packageName)
                .put("display_name", grant.label)
                .put("tier", grant.tier.name.toSnakeCase())
                .put("system_ui", grant.systemUi)
        },
    ).toString()

    private fun actionResult(success: Boolean, detail: String): JSONObject = JSONObject()
        .put("success", success)
        .putNullable("package_name", currentPackage().takeIf(::isPackageAllowed))
        .put("generation", generation.get())
        .put("detail", detail)

    private fun encodeNodeRef(ref: NodeRef): String {
        val pathBytes = ref.path.fold(ByteBuffer.allocate(8 + 4 + 2 + ref.path.size * 2).apply {
            putLong(ref.generation)
            putInt(ref.windowId)
            putShort(ref.path.size.toShort())
        }) { buffer, value ->
            buffer.putShort(value.toShort())
        }.array()
        val mac = Mac.getInstance("HmacSHA256").apply {
            init(SecretKeySpec(tokenKey, "HmacSHA256"))
        }.doFinal(pathBytes).copyOf(12)
        return Base64.encodeToString(pathBytes + mac, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }

    private fun displaySize(): Pair<Int, Int> {
        val context = applicationContext ?: return 0 to 0
        val metrics = context.resources.displayMetrics
        return metrics.widthPixels to metrics.heightPixels
    }

    private fun checkSafeSurface(
        root: AccessibilityNodeInfo,
        packageName: String,
        epoch: Long,
        visitor: ((AccessibilityNodeInfo, Int, IntArray) -> Boolean)? = null,
    ): Boolean {
        val scan = scanComputerUseSurface(root, visitor = visitor)
        if (scan == ComputerUseSurfaceScan.MissingChild) return false
        if (ComputerUseSecurity.isHardBlockedSurface(
                packageName,
                containsSensitiveNode = scan == ComputerUseSurfaceScan.Sensitive,
                scanTruncated = scan == ComputerUseSurfaceScan.Incomplete,
            )
        ) {
            stopForSecurityViolation(SURFACE_VIOLATION, epoch)
            throw AndroidComputerUseFfiException.ProtectedSurface(SURFACE_VIOLATION)
        }
        return true
    }

    private suspend fun checkedWindow(
        tier: ComputerUseTier,
        expected: ComputerUseWindowTarget? = null,
        epoch: Long,
    ): ComputerUseWindowTarget = readWindow(epoch, tier, expected, observing = false) { root, target, _ ->
        if (checkSafeSurface(root, target.packageName, epoch)) target else null
    }

    private fun signalComputerUseChange() {
        windowChanges.signal()
        surfaceReviews.sessionChanged()
    }

    private suspend fun requireSurfaceReviewed(epoch: Long) {
        if (withTimeoutOrNull(5_000L) { surfaceReviews.await(epoch) } != true) {
            throw AndroidComputerUseFfiException.ProtectedSurface("界面安全检查未通过，操作已暂停")
        }
    }

    private fun queueSurfaceReview(service: LingXiAccessibilityService, epoch: Long) {
        // Capture the root now. Looking it up only on the worker can lose an entire
        // short-lived window. Never retain the AccessibilityEvent itself.
        val root = service.activeRoot()
        var transferred = false
        try {
            val target = root?.let { service.windowTarget(it) }
            if (root != null && target != null) {
                if (target.packageName == applicationContext?.packageName) return
                if (ComputerUseSecurity.isHardBlockedPackage(target.packageName) ||
                    ComputerUseTextBudget(MAX_EVENT_CHARACTERS).checkNode(root) != ComputerUseSurfaceScan.Safe
                ) {
                    stopForSecurityViolation(SURFACE_VIOLATION, epoch)
                    return
                }
            }
            transferred = true
            surfaceReviews.enqueue(
                epoch = epoch,
                generation = generation.get(),
                target = target,
                inspect = { reviewSurface(service, epoch, root) },
                release = { root?.recycle() },
            )
        } finally {
            if (!transferred) root?.recycle()
        }
    }

    private suspend fun reviewSurface(
        service: LingXiAccessibilityService,
        epoch: Long,
        captured: AccessibilityNodeInfo?,
    ): Boolean {
        // A root or a child can be briefly unavailable during a layout transition.
        // Retry only absence, never a positive match, error or exceeded budget.
        repeat(3) { attempt ->
            if (attempt != 0) delay(40)
            if (sessionEpoch.get() != epoch || accessibility !== service) return false
            val root = if (attempt == 0) captured else service.activeRoot()
            if (root == null) return@repeat
            try {
                val packageName = root.packageName?.toString().orEmpty()
                if (packageName.isBlank()) return@repeat
                if (!shouldInspectComputerUseSurface(applicationContext?.packageName, packageName)) return true
                if (ComputerUseSecurity.isHardBlockedPackage(packageName)) return false
                when (scanComputerUseSurface(root)) {
                    ComputerUseSurfaceScan.Safe -> return true
                    ComputerUseSurfaceScan.MissingChild -> Unit
                    ComputerUseSurfaceScan.Sensitive, ComputerUseSurfaceScan.Incomplete -> return false
                }
            } finally {
                if (attempt != 0) root.recycle()
            }
        }
        return false
    }

    private fun stopForSecurityViolation(message: String, epoch: Long) {
        val context = applicationContext ?: return
        if (
            !ComputerUseSecurity.hasActiveAuthorization(
                mutableState.value.sessionState,
                hasInMemoryGrants(),
            )
        ) {
            return
        }
        stopSession(context, "security-violation", epoch, message)
    }

    private fun JSONObject.coordinateTarget(nodes: List<NodeSnapshot>): NodeSnapshot? {
        if (!has("x") || !has("y") || isNull("x") || isNull("y")) return null
        val x = optInt("x")
        val y = optInt("y")
        return nodes.asSequence()
            .filter { node ->
                val bounds = node.json.getJSONObject("bounds")
                x in bounds.getInt("left") until bounds.getInt("right") &&
                    y in bounds.getInt("top") until bounds.getInt("bottom")
            }
            .minByOrNull { node ->
                val bounds = node.json.getJSONObject("bounds")
                (bounds.getInt("right") - bounds.getInt("left")) *
                    (bounds.getInt("bottom") - bounds.getInt("top"))
            }
    }

    private fun rebindApprovedNode(
        action: JSONObject,
        original: NodeSnapshot?,
        refreshed: List<NodeSnapshot>,
    ): NodeSnapshot? {
        if (original == null) {
            if (action.coordinateTarget(refreshed) != null) {
                throw AndroidComputerUseFfiException.StaleNode("确认期间目标已变化")
            }
            return null
        }

        val candidate = if (
            action.isNull("node_id") &&
            !action.isNull("x") &&
            !action.isNull("y")
        ) {
            action.coordinateTarget(refreshed)
        } else {
            refreshed.filter { original.hasSameStableTarget(it) }.singleOrNull()
        }
        if (candidate == null || !original.hasSameStableTarget(candidate)) {
            throw AndroidComputerUseFfiException.StaleNode(
                "确认期间目标界面已变化，请重新读取界面并再次操作",
            )
        }
        return candidate
    }

    private fun NodeSnapshot.hasSameStableTarget(other: NodeSnapshot): Boolean {
        fun JSONObject.stableString(key: String): String? =
            optString(key).takeIf(String::isNotBlank)

        val resourceId = json.stableString("resource_id")
        val otherResourceId = other.json.stableString("resource_id")
        if (resourceId != otherResourceId || focused != other.focused) return false
        if (json.optString("class_name") != other.json.optString("class_name")) return false
        if (summary != other.summary) return false

        val bounds = json.getJSONObject("bounds")
        val otherBounds = other.json.getJSONObject("bounds")
        return listOf("left", "top", "right", "bottom").all { key ->
            bounds.optInt(key) == otherBounds.optInt(key)
        }
    }

    private fun JSONArray?.orEmptyStrings(): List<String> {
        if (this == null) return emptyList()
        return buildList {
            for (index in 0 until length()) {
                optString(index).takeIf(String::isNotBlank)?.let(::add)
            }
        }
    }

    private fun String.toTier(): ComputerUseTier = when (lowercase()) {
        "read" -> ComputerUseTier.Read
        "click" -> ComputerUseTier.Click
        "full" -> ComputerUseTier.Full
        else -> throw AndroidComputerUseFfiException.PermissionDenied("无效权限等级")
    }

    private fun String.toSnakeCase(): String =
        replace(Regex("([a-z])([A-Z])"), "$1_$2").lowercase()

    private fun JSONObject.putNullable(key: String, value: Any?): JSONObject =
        put(key, value ?: JSONObject.NULL)

    private fun safeApprovalSummary(action: String, raw: String): String {
        val sensitive = Regex(
            "(password|passcode|密码|验证码|otp|银行卡|card|cvv|cvc)",
            RegexOption.IGNORE_CASE,
        )
        return if (sensitive.containsMatchIn(raw)) {
            "$action · 敏感内容已隐藏"
        } else {
            "$action · ${raw.take(120)}"
        }
    }

    private fun isSystemUi(current: String, requested: String): Boolean =
        requested == SYSTEM_UI_PACKAGE && isSystemSurfacePackage(current)

    private fun isSystemSurfacePackage(packageName: String): Boolean {
        if (packageName == SYSTEM_UI_PACKAGE) return true
        if (packageName in setOf("com.android.launcher3", "com.google.android.apps.nexuslauncher")) {
            return true
        }
        val context = applicationContext ?: return false
        val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
        return context.packageManager.resolveActivity(home, PackageManager.MATCH_DEFAULT_ONLY)
            ?.activityInfo
            ?.packageName == packageName
    }

    private data class NodeRef(
        val generation: Long,
        val windowId: Int,
        val path: IntArray,
    )

    private data class NodeSnapshot(
        val token: String,
        val ref: NodeRef,
        val json: JSONObject,
        val encoded: String,
        val summary: String,
        val focused: Boolean,
    )

    private data class TreeSnapshot(
        val tree: ComputerUseTree,
        val nodes: List<NodeSnapshot>,
        val target: ComputerUseWindowTarget,
    )

    private const val APPROVAL_NOTIFICATION_ID = 0x4356
}

/** A rejected step ends this action and the enclosing batch, even after earlier progress. */
internal suspend fun ComputerUseActionReceipt.performScrollSteps(
    amount: Int,
    dispatch: suspend () -> Boolean,
): Boolean {
    val planned = amount.coerceIn(1, 10)
    repeat(planned) { accepted ->
        if (!dispatch()) {
            if (accepted > 0) partialScroll(accepted, planned)
            return false
        }
    }
    return true
}

internal fun AudioOperationException.toComputerUseAudioFfiException(): AndroidComputerUseFfiException = when (kind) {
    DeviceAudioErrorKind.PermissionDenied -> AndroidComputerUseFfiException.PermissionDenied(
        message ?: "麦克风权限未授予",
    )
    DeviceAudioErrorKind.Timeout -> AndroidComputerUseFfiException.Timeout(message ?: "音频操作超时")
    DeviceAudioErrorKind.Unsupported -> AndroidComputerUseFfiException.Unsupported(message ?: "音频操作不受支持")
    DeviceAudioErrorKind.Busy -> AndroidComputerUseFfiException.Other(
        "音频设备暂时繁忙，请稍后重试：${message ?: "audio operation is busy"}",
    )
    else -> AndroidComputerUseFfiException.Other("${kind.name.lowercase()}: ${message ?: "音频操作失败"}")
}

private suspend fun requireComputerUseAudioOwner(): String =
    currentCoroutineContext()[ComputerUseCallOwner]?.value
        ?: throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "The originating Computer Use owner is unavailable.")
