package com.lingxi.code.voice.audio

import kotlinx.coroutines.sync.Mutex

/** Logical interaction, independent of short-lived capture/playback leases.
 * Flow keeps one claim through recognition, tool waits and duplex replies. */
internal class AudioInteraction {
    private var current: Claim? = null
    private var speech: Claim? = null
    private var speechAdmission: Mutex? = null

    inner class Claim internal constructor() {
        fun release() = synchronized(this@AudioInteraction) {
            if (current === this) current = null
            if (speech === this) {
                speech = null
                speechAdmission = null
            }
        }
    }

    // Explicit input can reserve while automatic speech drains only when it
    // will wait on the exact same mutex before touching the device.
    @Synchronized fun acquire(admission: Mutex? = null): Claim? {
        if (current != null || (speech != null && (admission == null || admission !== speechAdmission))) return null
        return Claim().also { current = it }
    }

    @Synchronized fun acquireSpeech(admission: Mutex?): Claim? {
        if (current != null || speech != null) return null
        speechAdmission = admission
        return Claim().also { speech = it }
    }

    companion object {
        val shared = AudioInteraction()
    }
}
