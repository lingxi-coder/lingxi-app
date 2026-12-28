package com.lingxi.code.computeruse

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Region
import android.view.WindowInsets
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ComputerUseWindowIsolationTest {
    private val frame = ComputerUseWindowFrame(
        display = Rect(0, 0, 12, 18),
        root = Rect(2, 4, 10, 14),
        window = Rect(2, 4, 10, 14),
        visible = Region(2, 5, 10, 13).apply {
            op(Rect(5, 7, 7, 11), Region.Op.DIFFERENCE)
        },
    )

    @Test
    fun excludesHiddenOrInvertedScrollChildrenAndClipsVisibleEdges() {
        assertEquals(null, visibleNodeBounds(true, Rect(34, 2903, 686, 1515), 720, 1560))
        assertEquals(null, visibleNodeBounds(false, Rect(34, 444, 686, 547), 720, 1560))
        assertEquals(null, visibleNodeBounds(true, Rect(34, 1560, 686, 1663), 720, 1560))
        assertEquals(Rect(34, 1515, 686, 1560), visibleNodeBounds(true, Rect(34, 1515, 686, 1618), 720, 1560))
    }

    @Test
    @SdkSuppress(minSdkVersion = 34)
    fun onlyWindowCaptureKeepsAppPixelsAlongBackGestureEdges() {
        val gesture = WindowInsets.Type.systemGestures()
        val decorations = WindowInsets.Type.displayCutout() or WindowInsets.Type.systemBars()
        assertEquals(decorations, ComputerUseFramePurpose.WindowCapture.excludedInsets())
        assertEquals(decorations or gesture, ComputerUseFramePurpose.Gesture.excludedInsets())
        assertEquals(decorations or gesture, ComputerUseFramePurpose.DisplayCapture.excludedInsets())
    }

    @Test
    fun gestureMayNotCrossAnOverlayEvenWithBothEndsInTheApp() {
        assertTrue(frame.containsStroke(2f, 5f, 9f, 5f))
        assertFalse(frame.containsStroke(2f, 8f, 9f, 8f))
        assertFalse(frame.containsStroke(2f, 4f, 2f, 4f))
        assertFalse(frame.containsStroke(9.8f, 5f, 9.8f, 5f))
    }

    @Test
    fun capturePreservesScreenCoordinatesAndMasksOtherPixels() {
        for (windowOnly in listOf(true, false)) {
            val bounds = if (windowOnly) frame.window else frame.display
            val source = Bitmap.createBitmap(bounds.width(), bounds.height(), Bitmap.Config.ARGB_8888)
            source.eraseColor(Color.RED)
            source.setPixel(3 - bounds.left, 6 - bounds.top, Color.GREEN)
            val capture = frame.encode(source, windowOnly)
            source.recycle()
            assertEquals(12, capture.width)
            assertEquals(18, capture.height)
            val result = BitmapFactory.decodeByteArray(capture.pngBytes, 0, capture.pngBytes.size)
            assertEquals(Color.GREEN, result.getPixel(3, 6))
            assertEquals(Color.RED, result.getPixel(7, 12))
            assertEquals(Color.BLACK, result.getPixel(3, 4))
            assertEquals(Color.BLACK, result.getPixel(6, 8))
            assertEquals(Color.BLACK, result.getPixel(11, 17))
            result.recycle()
        }
    }

    @Test
    fun paddedDisplayPreservesPixelCoordinatesAndMasksOverlays() {
        val padded = Bitmap.createBitmap(16, 18, Bitmap.Config.ARGB_8888)
        try {
            padded.eraseColor(Color.RED)
            padded.setPixel(3, 6, Color.GREEN)
            padded.setPixel(12, 6, Color.BLUE)
            val bytes = frame.encodePaddedDisplay(padded).pngBytes
            val result = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            try {
                assertEquals(12, result.width)
                assertEquals(Color.GREEN, result.getPixel(3, 6))
                assertEquals(Color.RED, result.getPixel(9, 6))
                assertEquals(Color.BLACK, result.getPixel(6, 8))
                assertEquals(Color.BLACK, result.getPixel(11, 6))
            } finally {
                result.recycle()
            }
        } finally {
            padded.recycle()
        }
    }

    @Test(expected = AndroidComputerUseFfiException.ProtectedSurface::class)
    fun mismatchedDisplayGeometryFailsClosed() {
        val rotated = Bitmap.createBitmap(18, 12, Bitmap.Config.ARGB_8888)
        try {
            frame.encode(rotated, windowOnly = false)
        } finally {
            rotated.recycle()
        }
    }
}
