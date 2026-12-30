package com.lingxi.code.voice

import com.lingxi.code.settings.VoiceCapabilitySnapshot
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioConversationPreference
import com.lingxi.code.voice.audio.AudioReadiness
import com.lingxi.code.voice.audio.ProviderAudioCapability
import org.junit.Assert.*
import org.junit.Test

class AudioSetupGuidanceTest {
    @Test fun flowSetupChecksOnlyItsOwnRoutesAndKeepsQuotaSeparate() {
        val standard = AudioConfigurationV4()
        val realtime = standard.copy(conversation = AudioConversationPreference(mode = "realtime"))
        val ready = VoiceCapabilitySnapshot(
            recognitionReadiness = AudioReadiness.AVAILABLE,
            speechReadiness = AudioReadiness.AVAILABLE,
        )
        assertNull(ready.flowSetupGuidance(standard, false))
        assertNull(ready.copy(recognitionReadiness = AudioReadiness.PERMISSION_REQUIRED).flowSetupGuidance(standard, false))
        assertNotNull(ready.copy(recognitionSupported = false).flowSetupGuidance(standard, false))
        assertNotNull(ready.copy(speechReadiness = AudioReadiness.UNAVAILABLE).flowSetupGuidance(standard, false))
        assertEquals(AudioSetupGuidance.Realtime, ready.flowSetupGuidance(realtime, false))
        val native = VoiceCapabilitySnapshot(
            providerRealtime = ProviderAudioCapability(true, "ready", null, "account", "provider", "model"),
        )
        assertNull(native.flowSetupGuidance(realtime, false))
        assertEquals(AudioSetupGuidance.Quota, ready.flowSetupGuidance(standard, true))
        assertEquals(AudioSetupGuidance.Quota, native.flowSetupGuidance(realtime, true))
    }

    @Test fun classifiesRecoveryWithoutExposingRawProviderMessages() {
        assertEquals(AudioSetupGuidance.Retry, AudioSetupGuidance.fromError(message = "HTTP 429 secret-token"))
        assertEquals(AudioSetupGuidance.Quota, AudioSetupGuidance.fromError(message = "quota_exhausted"))
        assertEquals(AudioSetupGuidance.Configuration, AudioSetupGuidance.fromError(message = "needs_auth"))
        assertEquals(AudioSetupGuidance.Permission, AudioSetupGuidance.fromError("permission_denied"))
        assertEquals(AudioSetupGuidance.Configuration, AudioSetupGuidance.fromError("unsupported"))
        assertEquals(AudioSetupGuidance.Configuration, AudioSetupGuidance.fromError("model_missing"))
        assertEquals(AudioSetupGuidance.Configuration, AudioSetupGuidance.fromError(message = "systemUnavailable"))
        assertEquals(AudioSetupGuidance.Retry, AudioSetupGuidance.fromError("no_speech"))
        assertNull(AudioSetupGuidance.fromError("cancelled"))
    }
}
