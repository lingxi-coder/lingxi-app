package com.lingxi.code.computeruse

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.hardware.display.DisplayManager
import android.os.Build
import android.view.Display
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.annotation.RequiresApi
import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeout

class LingXiAccessibilityService : AccessibilityService() {
    private val gestureGate = ComputerUseGestureGate()

    @Volatile
    internal var windowTransition: Long = 0
        private set

    internal val screenManager: WindowManager by lazy {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            createDisplayContext(checkNotNull(display))
                .createWindowContext(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY, null)
                .getSystemService(WindowManager::class.java)
        } else {
            getSystemService(WindowManager::class.java)
        }
    }

    override fun onCreate() {
        super.onCreate()
        // Some vendor builds can recreate and bind the service without
        // delivering onServiceConnected() again to the new app lifecycle.
        // Registering the live instance here keeps UI and start checks aligned
        // with the service the system is actually running.
        ComputerUseFeatureProvider.onAccessibilityConnected(this)
    }

    override fun onServiceConnected() {
        serviceInfo = serviceInfo.apply {
            flags = flags or
                AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS or
                AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
                AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
        }
        ComputerUseFeatureProvider.onAccessibilityConnected(this)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
            event.eventType == AccessibilityEvent.TYPE_WINDOWS_CHANGED
        ) {
            // A display capture may have observed a transient window that is gone by delivery.
            windowTransition++
        }
        ComputerUseFeatureProvider.onAccessibilityEvent(this, event)
    }

    override fun onInterrupt() {
        // onInterrupt() asks an AccessibilityService to stop active feedback;
        // it does not mean the service was disabled or disconnected.
        cancelPendingGestures()
    }

    override fun onDestroy() {
        ComputerUseFeatureProvider.onAccessibilityDisconnected(
            this,
            "无障碍服务已断开",
        )
        super.onDestroy()
    }

    internal fun activeRoot(): AccessibilityNodeInfo? = rootInActiveWindow

    private suspend fun gesture(
        strokes: List<GestureDescription.StrokeDescription>,
    ): Boolean {
        val gestureToken = gestureGate.begin() ?: return false
        val deferred = CompletableDeferred<Boolean>()
        return try {
            val description = GestureDescription.Builder().also { builder ->
                strokes.forEach(builder::addStroke)
            }.build()
            currentCoroutineContext().ensureActive()
            val accepted = dispatchGesture(
                description,
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        deferred.complete(true)
                    }

                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        deferred.complete(false)
                    }
                },
                null,
            )
            if (!accepted) return false
            val lastEnd = strokes.maxOf { it.startTime + it.duration }
            kotlinx.coroutines.withTimeoutOrNull(gestureCallbackTimeoutMs(lastEnd)) { deferred.await() }
                ?: throw AndroidComputerUseFfiException.Timeout("手势结果未知，请先核对界面，不要直接重试")
        } finally {
            gestureGate.finish(gestureToken)
        }
    }

    internal suspend fun tap(
        x: Float,
        y: Float,
        durationMs: Long,
        target: ComputerUseWindowTarget,
    ): Boolean {
        requireTouchable(target, x, y)
        val path = Path().apply { moveTo(x, y) }
        return gesture(
            listOf(
                GestureDescription.StrokeDescription(
                    path,
                    0,
                    durationMs.coerceIn(1, 5_000),
                ),
            ),
        )
    }

    internal suspend fun swipe(
        startX: Float,
        startY: Float,
        endX: Float,
        endY: Float,
        durationMs: Long,
        target: ComputerUseWindowTarget,
    ): Boolean {
        requireTouchable(target, startX, startY, endX, endY)
        val path = Path().apply {
            moveTo(startX, startY)
            lineTo(endX, endY)
        }
        return gesture(
            listOf(
                GestureDescription.StrokeDescription(
                    path,
                    0,
                    durationMs.coerceIn(50, 5_000),
                ),
            ),
        )
    }

    internal suspend fun pinch(
        centerX: Float,
        centerY: Float,
        scale: Float,
        durationMs: Long,
        target: ComputerUseWindowTarget,
    ): Boolean {
        val radius = 120f
        val endRadius = radius * scale.coerceIn(0.1f, 10f)
        val span = maxOf(radius, endRadius)
        requireTouchable(target, centerX - span, centerY, centerX + span, centerY)
        val left = Path().apply {
            moveTo(centerX - radius, centerY)
            lineTo(centerX - endRadius, centerY)
        }
        val right = Path().apply {
            moveTo(centerX + radius, centerY)
            lineTo(centerX + endRadius, centerY)
        }
        val duration = durationMs.coerceIn(100, 5_000)
        return gesture(
            listOf(
                GestureDescription.StrokeDescription(left, 0, duration),
                GestureDescription.StrokeDescription(right, 0, duration),
            ),
        )
    }

    internal fun cancelPendingGestures() {
        // Android exposes no inert "cancel gesture" API. Dispatching another
        // gesture cancels the old one but also injects a real pointer event, so
        // a stop path must never use a fake tap as cancellation. Invalidate the
        // tracked action instead; the cancelled agent coroutine and service
        // teardown prevent any subsequent action from being accepted.
        gestureGate.claimCancellation()
    }

    @RequiresApi(Build.VERSION_CODES.R)
    internal suspend fun captureWithAccessibility(target: ComputerUseWindowTarget): CapturedScreen {
        val windowOnly = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
        val purpose = if (windowOnly) ComputerUseFramePurpose.WindowCapture else ComputerUseFramePurpose.DisplayCapture
        val before = windowFrame(target, purpose)
        val deferred = CompletableDeferred<CapturedScreen>()
        val callback = object : TakeScreenshotCallback {
            override fun onSuccess(screenshot: ScreenshotResult) {
                runCatching {
                    screenshot.hardwareBuffer.use { buffer ->
                        if (!deferred.isActive) return
                        val wrapped = Bitmap.wrapHardwareBuffer(buffer, screenshot.colorSpace)
                            ?: error("Unable to wrap accessibility screenshot")
                        val bitmap = try {
                            wrapped.copy(Bitmap.Config.ARGB_8888, false)
                        } finally {
                            wrapped.recycle()
                        }
                        try {
                            before.encode(bitmap, windowOnly)
                        } finally {
                            bitmap.recycle()
                        }
                    }
                }.onSuccess(deferred::complete)
                    .onFailure(deferred::completeExceptionally)
            }

            override fun onFailure(errorCode: Int) {
                deferred.completeExceptionally(
                    when (errorCode) {
                        ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT ->
                            AndroidComputerUseFfiException.Other("截图请求过于频繁，请稍后重试")
                        ERROR_TAKE_SCREENSHOT_SECURE_WINDOW ->
                            AndroidComputerUseFfiException.ProtectedSurface("目标窗口禁止截图")
                        else -> AndroidComputerUseFfiException.Other("Android 截图失败（$errorCode）")
                    },
                )
            }
        }
        val executor = Dispatchers.Default.asExecutor()
        // Never fall back to a full-display screenshot if window capture fails.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            takeScreenshotOfWindow(target.windowId, executor, callback)
        } else {
            takeScreenshot(Display.DEFAULT_DISPLAY, executor, callback)
        }
        return try {
            val result = withTimeout(5_000) { deferred.await() }
            if (before != windowFrame(target, purpose)) {
                throw AndroidComputerUseFfiException.StaleNode("截图期间目标窗口已变化")
            }
            result
        } finally {
            deferred.cancel()
        }
    }
}

internal fun invalidatesComputerUseSnapshot(windowId: Int, eventWindowId: Int, eventType: Int): Boolean =
    windowId < 0 || eventWindowId < 0 || windowId == eventWindowId || when (eventType) {
        AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED,
        AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED,
        AccessibilityEvent.TYPE_VIEW_SCROLLED,
        AccessibilityEvent.TYPE_VIEW_FOCUSED -> false
        else -> true
    }

/** Include callback scheduling time even when the longest stroke lasts five seconds. */
internal fun gestureCallbackTimeoutMs(lastStrokeEndMs: Long): Long =
    maxOf(5_000L, lastStrokeEndMs.coerceIn(0, 5_000) + 1_500)
