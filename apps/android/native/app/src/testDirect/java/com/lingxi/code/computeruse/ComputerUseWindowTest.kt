package com.lingxi.code.computeruse

import android.view.accessibility.AccessibilityEvent
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerUseWindowTest {
    @Test
    fun onlyIgnoresLocalChangesInAKnownDifferentWindow() {
        val content = AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
        assertFalse(invalidatesComputerUseSnapshot(29, 2, content))
        assertTrue(invalidatesComputerUseSnapshot(29, 29, content))
        assertTrue(invalidatesComputerUseSnapshot(29, -1, content))
        assertTrue(invalidatesComputerUseSnapshot(-1, 2, content))
        assertTrue(invalidatesComputerUseSnapshot(29, 2, AccessibilityEvent.TYPE_WINDOWS_CHANGED))
        assertTrue(invalidatesComputerUseSnapshot(29, 2, AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED))
        assertTrue(invalidatesComputerUseSnapshot(29, 29, AccessibilityEvent.TYPE_VIEW_SCROLLED))
    }

    @Test
    fun strokeIncludesBothEndpointsAndTheirRoundedPixelCoordinates() {
        assertTrue(gestureFitsDisplay(0f, 0f, 99f, 199f, 100, 200))
        assertTrue(gestureFitsDisplay(98.6f, 198.2f, 1f, 1f, 100, 200))
        assertFalse(gestureFitsDisplay(-0.1f, 5f, 50f, 50f, 100, 200))
        assertFalse(gestureFitsDisplay(20f, 200f, 50f, 50f, 100, 200))
        assertFalse(gestureFitsDisplay(10f, 10f, 99.8f, 100f, 100, 200))
        assertFalse(gestureFitsDisplay(10f, 10f, 50f, 200f, 100, 200))
    }

    @Test
    fun invalidNumbersFailBeforeCreatingAndroidGesturePaths() {
        for (invalid in listOf(Float.NaN, Float.POSITIVE_INFINITY, Float.NEGATIVE_INFINITY)) {
            assertFalse(gestureFitsDisplay(invalid, 0f, 20f, 20f, 100, 200))
            assertFalse(gestureFitsDisplay(0f, invalid, 20f, 20f, 100, 200))
            assertFalse(gestureFitsDisplay(0f, 0f, invalid, 20f, 100, 200))
            assertFalse(gestureFitsDisplay(0f, 0f, 20f, invalid, 100, 200))
        }
    }
}
