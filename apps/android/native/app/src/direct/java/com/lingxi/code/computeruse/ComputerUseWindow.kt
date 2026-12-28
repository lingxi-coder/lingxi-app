package com.lingxi.code.computeruse

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Region
import android.os.Build
import android.view.WindowInsets
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import java.io.ByteArrayOutputStream
import kotlin.math.ceil

internal data class ComputerUseWindowTarget(val packageName: String, val windowId: Int)

internal fun LingXiAccessibilityService.windowTarget(root: AccessibilityNodeInfo): ComputerUseWindowTarget =
    ComputerUseWindowTarget(root.packageName?.toString().orEmpty(), root.windowId)

// Scroll views can report clipped children with inverted bounds, even for enabled buttons.
internal fun visibleNodeBounds(visible: Boolean, bounds: Rect, width: Int, height: Int): Rect? =
    bounds.takeIf { visible && !it.isEmpty && it.intersect(0, 0, width, height) }

internal fun AccessibilityNodeInfo.visibleBounds(display: Pair<Int, Int>): Rect? =
    visibleNodeBounds(isVisibleToUser, Rect().also(::getBoundsInScreen), display.first, display.second)

private fun rejectWindow(): Nothing = throw AndroidComputerUseFfiException.ProtectedSurface(
    "目标窗口已变化、被遮挡或无法安全隔离，请切回已授权的应用",
)

internal data class ComputerUseWindowFrame(
    val display: Rect,
    val root: Rect,
    val window: Rect,
    val visible: Region,
    val transition: Long = 0,
) {
    /** Keep coordinates in display pixels even when Android returns an app-sized surface. */
    fun encode(source: Bitmap, windowOnly: Boolean): CapturedScreen {
        val frame = when {
            source.width == display.width() && source.height == display.height() -> display
            windowOnly && source.width == root.width() && source.height == root.height() -> root
            windowOnly && source.width == window.width() && source.height == window.height() -> window
            else -> rejectWindow()
        }
        return maskedPng(source, null, frame)
    }

    /** ImageReader padding is on the right only. Never stretch or expose padding pixels. */
    fun encodePaddedDisplay(source: Bitmap): CapturedScreen {
        if (source.width < display.width() || source.height != display.height()) rejectWindow()
        return maskedPng(source, Rect(0, 0, display.width(), display.height()), display)
    }

    private fun maskedPng(source: Bitmap, crop: Rect?, frame: Rect): CapturedScreen {
        val result = Bitmap.createBitmap(display.width(), display.height(), Bitmap.Config.ARGB_8888)
        return try {
            Canvas(result).apply {
                drawColor(Color.BLACK)
                clipPath(visible.boundaryPath)
                drawBitmap(source, crop, frame, null)
            }
            val bytes = ByteArrayOutputStream().use {
                check(result.compress(Bitmap.CompressFormat.PNG, 100, it))
                it.toByteArray()
            }
            CapturedScreen(result.width, result.height, bytes)
        } finally {
            result.recycle()
        }
    }
}

internal enum class ComputerUseFramePurpose {
    Gesture, DisplayCapture, WindowCapture;

    // Back-gesture margins can contain app text. Keep them out of input and full-display
    // capture, but a window-only bitmap contains the app's own pixels along those edges.
    @androidx.annotation.RequiresApi(Build.VERSION_CODES.R)
    fun excludedInsets(): Int {
        val decorations = WindowInsets.Type.displayCutout() or WindowInsets.Type.systemBars()
        return if (this == WindowCapture) decorations else decorations or WindowInsets.Type.systemGestures()
    }
}

@Suppress("DEPRECATION")
internal fun LingXiAccessibilityService.windowFrame(
    target: ComputerUseWindowTarget,
    purpose: ComputerUseFramePurpose,
): ComputerUseWindowFrame {
    val transition = windowTransition
    val node = activeRoot() ?: rejectWindow()
    val rootBounds = try {
        if (target.packageName.isBlank() || target != windowTarget(node)) rejectWindow()
        Rect().also(node::getBoundsInScreen)
    } finally {
        node.recycle()
    }
    // getWindows() only contains interactive windows on the default display, topmost first.
    val all = windows
    try {
        val active = all.singleOrNull { it.id == target.windowId && it.isActive } ?: rejectWindow()
        val display = Rect()
        val safe = Rect()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val metrics = screenManager.maximumWindowMetrics
            display.set(metrics.bounds)
            val insets = metrics.windowInsets.getInsetsIgnoringVisibility(purpose.excludedInsets())
            safe.set(display)
            safe.inset(insets.left, insets.top, insets.right, insets.bottom)
        } else {
            // Android 10 has no WindowMetrics. Reserve both edges on rotated displays
            // where OEMs can place the navigation bar on either side.
            val screen = screenManager.defaultDisplay
            val metrics = android.util.DisplayMetrics().also(screen::getRealMetrics)
            val app = android.util.DisplayMetrics().also(screen::getMetrics)
            display.set(0, 0, metrics.widthPixels, metrics.heightPixels)
            val side = maxOf(display.width() - app.widthPixels, ceil(24 * metrics.density).toInt())
            val bottom = maxOf(display.height() - app.heightPixels, ceil(48 * metrics.density).toInt())
            val cutout = screen.cutout
            safe.set(
                maxOf(side, cutout?.safeInsetLeft ?: 0),
                maxOf(ceil(32 * metrics.density).toInt(), cutout?.safeInsetTop ?: 0),
                display.right - maxOf(side, cutout?.safeInsetRight ?: 0),
                display.bottom - maxOf(bottom, cutout?.safeInsetBottom ?: 0),
            )
        }
        if (display.left != 0 || display.top != 0 || safe.isEmpty) rejectWindow()
        val bounds = Rect().also(active::getBoundsInScreen)
        val visible = Region(bounds)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) active.getRegionInScreen(visible)
        visible.op(rootBounds, Region.Op.INTERSECT)
        visible.op(safe, Region.Op.INTERSECT)
        for (other in all) {
            if (other.id == target.windowId) continue
            val otherBounds = Rect().also(other::getBoundsInScreen)
            if (purpose == ComputerUseFramePurpose.DisplayCapture) {
                // A display bitmap can contain other apps, dialogs, the keyboard or overlays.
                // Only allow system decorations entirely outside the retained pixels.
                if (other.type != AccessibilityWindowInfo.TYPE_SYSTEM ||
                    Rect.intersects(otherBounds, visible.bounds)
                ) rejectWindow()
            } else if (other.layer >= active.layer) {
                visible.op(otherBounds, Region.Op.DIFFERENCE)
            }
        }
        if (visible.isEmpty || windowTransition != transition) rejectWindow()
        return ComputerUseWindowFrame(display, rootBounds, bounds, visible, transition)
    } finally {
        all.forEach(AccessibilityWindowInfo::recycle)
    }
}

/** The entire stroke must fit, including rounded injection coordinates and any holes in the region. */
internal fun LingXiAccessibilityService.requireTouchable(
    target: ComputerUseWindowTarget,
    x: Float,
    y: Float,
    endX: Float = x,
    endY: Float = y,
) {
    if (!windowFrame(target, ComputerUseFramePurpose.Gesture).containsStroke(x, y, endX, endY)) rejectWindow()
}

internal fun ComputerUseWindowFrame.containsStroke(
    x: Float, y: Float, endX: Float, endY: Float,
): Boolean {
    if (!gestureFitsDisplay(x, y, endX, endY, display.width(), display.height())) return false
    val footprint = Region(
        minOf(x, endX).toInt(),
        minOf(y, endY).toInt(),
        ceil(maxOf(x, endX)).toInt() + 1,
        ceil(maxOf(y, endY)).toInt() + 1,
    )
    return !footprint.op(visible, Region.Op.DIFFERENCE)
}

internal fun gestureFitsDisplay(
    x: Float, y: Float, endX: Float, endY: Float, width: Int, height: Int,
): Boolean = x >= 0f && endX >= 0f && y >= 0f && endY >= 0f &&
    ceil(x) < width && ceil(endX) < width && ceil(y) < height && ceil(endY) < height
