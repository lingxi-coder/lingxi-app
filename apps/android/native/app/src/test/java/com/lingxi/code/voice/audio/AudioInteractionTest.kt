package com.lingxi.code.voice.audio

import org.junit.Assert.assertNull
import org.junit.Test

class AudioInteractionTest {
    @Test fun oneOwnerUntilCloseAndLateStopDoesNotRetireReplacement() {
        val lane = AudioInteraction()
        val recording = checkNotNull(lane.acquire())
        assertNull(lane.acquire())
        recording.release()
        val flow = checkNotNull(lane.acquire())
        recording.release()
        assertNull(lane.acquire())
        flow.release()
        checkNotNull(lane.acquire()).release()
    }
}
