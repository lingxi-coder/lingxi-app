package com.lingxi.code.voice

import org.junit.Assert.assertEquals
import org.junit.Test

class FlowCloseCancellationTest {
    @Test fun dragRemainsInsideSafeHeightAfterRotationOrKeyboardChanges() {
        assertEquals(0f, flowPanelY(-10f, 700, 90), 0f)
        assertEquals(610f, flowPanelY(800f, 700, 90), 0f)
        assertEquals(150f, flowPanelY(610f, 240, 90), 0f)
        assertEquals(0f, flowPanelY(320f, 80, 90), 0f)
    }

    @Test
    fun explicitCloseAndVisibilityExitCancelOncePerVisibleSession() {
        val closeCancellation = FlowCloseCancellation()
        var cancellationCount = 0
        val onCancel = { cancellationCount += 1 }

        closeCancellation.onVisibilityChanged(false, onCancel)
        assertEquals(0, cancellationCount)

        closeCancellation.onVisibilityChanged(true, onCancel)
        closeCancellation.cancelOnce(onCancel)
        closeCancellation.onVisibilityChanged(false, onCancel)
        closeCancellation.onVisibilityChanged(false, onCancel)
        assertEquals(1, cancellationCount)

        closeCancellation.onVisibilityChanged(true, onCancel)
        closeCancellation.onVisibilityChanged(false, onCancel)
        assertEquals(2, cancellationCount)
    }
}
