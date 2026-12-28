package com.lingxi.code.computeruse

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Handler
import android.os.Looper
import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

/** Android 10 only. Never reuse the image queue across application or window changes. */
internal class MediaProjectionCapture(
    private val context: Context,
    private val onStopped: () -> Unit,
) {
    private val handler = Handler(Looper.getMainLooper())

    @Volatile private var projection: MediaProjection? = null
    @Volatile private var pending: CompletableDeferred<Unit>? = null

    fun start(resultCode: Int, resultData: Intent) {
        check(resultCode == Activity.RESULT_OK) { "MediaProjection permission was not granted" }
        close()
        val manager = context.getSystemService(MediaProjectionManager::class.java)
        val current = manager.getMediaProjection(resultCode, resultData)
            ?: error("MediaProjection token is unavailable")
        current.registerCallback(
            object : MediaProjection.Callback() {
                override fun onStop() {
                    if (projection !== current) return
                    projection = null
                    pending?.completeExceptionally(AndroidComputerUseFfiException.SessionInactive())
                    onStopped()
                }
            },
            handler,
        )
        projection = current
    }

    suspend fun capturePng(
        service: LingXiAccessibilityService,
        target: ComputerUseWindowTarget,
    ): CapturedScreen = withContext(Dispatchers.Default) {
        val current = projection ?: throw AndroidComputerUseFfiException.SessionInactive()
        val frame = service.windowFrame(target, ComputerUseFramePurpose.DisplayCapture)
        val width = frame.display.width()
        val height = frame.display.height()
        val available = CompletableDeferred<Unit>()
        val result = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2).use { reader ->
            reader.setOnImageAvailableListener({ available.complete(Unit) }, handler)
            pending = available
            try {
                if (projection !== current) throw AndroidComputerUseFfiException.SessionInactive()
                val display = current.createVirtualDisplay(
                    "LingXiComputerUse",
                    width,
                    height,
                    context.resources.displayMetrics.densityDpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    reader.surface,
                    null,
                    handler,
                ) ?: error("Cannot create screen capture display")
                try {
                    withTimeout(5_000) { available.await() }
                    checkNotNull(reader.acquireLatestImage()).use { image ->
                        val plane = image.planes[0]
                        check(plane.pixelStride == 4 && plane.rowStride % plane.pixelStride == 0)
                        val padded = Bitmap.createBitmap(
                            plane.rowStride / plane.pixelStride,
                            height,
                            Bitmap.Config.ARGB_8888,
                        )
                        try {
                            padded.copyPixelsFromBuffer(plane.buffer)
                            frame.encodePaddedDisplay(padded)
                        } finally {
                            padded.recycle()
                        }
                    }
                } finally {
                    display.release()
                }
            } finally {
                reader.setOnImageAvailableListener(null, null)
                pending = null
            }
        }
        if (projection !== current) throw AndroidComputerUseFfiException.SessionInactive()
        if (frame != service.windowFrame(target, ComputerUseFramePurpose.DisplayCapture)) {
            throw AndroidComputerUseFfiException.StaleNode("截图期间目标窗口已变化")
        }
        result
    }

    fun close() {
        val current = projection
        projection = null
        pending?.completeExceptionally(AndroidComputerUseFfiException.SessionInactive())
        current?.stop()
    }
}

internal data class CapturedScreen(
    val width: Int,
    val height: Int,
    val pngBytes: ByteArray,
)
