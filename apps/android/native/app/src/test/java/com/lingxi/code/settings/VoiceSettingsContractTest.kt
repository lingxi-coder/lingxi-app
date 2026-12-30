package com.lingxi.code.settings

import com.lingxi.code.voice.VoiceInputLimit
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioReadiness
import com.lingxi.code.voice.audio.AudioRecognitionPreference
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.AudioSpeechPreference
import com.lingxi.code.voice.audio.AudioVoiceSelection
import com.lingxi.code.voice.offline.ModelState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceSettingsContractTest {
    @Test
    fun listeningLimitMatchesDesktopAndRejectsUnknownPreferences() {
        val supported = listOf(15, 30, 60, 120, 180, 300, 600)
        assertEquals(supported, VoiceInputLimit.options)
        supported.forEach { assertEquals(it, VoiceInputLimit.normalized(it)) }
        listOf(-1, 0, 61, Int.MAX_VALUE).forEach { assertEquals(600, VoiceInputLimit.normalized(it)) }
    }


    @Test
    fun automaticRecognitionUsesSystemWhenAvailableEvenWithOfflineModelsInstalled() {
        val capability = VoiceSettingsCapabilityResolver.resolve(
            preferences = AudioConfigurationV4(
                recognition = AudioRecognitionPreference(source = AudioSource.AUTOMATIC),
                language = "zh-CN",
            ),
            platform = platformSnapshot(
                recognizerAvailable = true,
                modelStates = mapOf("sherpa.zipformer-zh-14m-mobile" to ModelState.Ready),
            ),
        )

        assertEquals(AudioSource.SYSTEM.value, capability.effectiveRecognitionBackend)
        assertEquals(AudioReadiness.AVAILABLE, capability.recognitionReadiness)
        assertTrue(capability.blockingIssues.isEmpty())
    }

    @Test
    fun blockedManualProfileDoesNotBlockAutomaticLocalFallbackOrHealthySpeech() {
        val speech = com.lingxi.code.voice.audio.ProviderAudioCapability(true,"ready",null,"account.B","openai","m",listOf("m"))
        val input = speech.copy(profileId = "account.A", accountIssue = com.lingxi.code.voice.audio.AudioAccountIssue.Quota)
        val automatic = VoiceSettingsCapabilityResolver.resolve(AudioConfigurationV4(), platformSnapshot(), input, speech)
        assertEquals(AudioSource.SYSTEM, automatic.recognitionRoute?.effective?.source)
        assertEquals(AudioSource.PROVIDER, automatic.speechRoute?.effective?.source)
        val manual = VoiceSettingsCapabilityResolver.resolve(AudioConfigurationV4(recognition = AudioRecognitionPreference(
            source = AudioSource.PROVIDER, cloud = com.lingxi.code.voice.audio.AudioCloudBinding("explicit_profile", "account.A")
        )), platformSnapshot(), input, speech)
        assertEquals(AudioReadiness.UNAVAILABLE, manual.recognitionReadiness)
        assertEquals(AudioReadiness.AVAILABLE, manual.speechReadiness)
    }

    @Test
    fun voiceAccountOptionsKeepDistinctIdsAcrossReorderingAndFilterDisabledBindings() {
        val profiles = listOf(com.lingxi.code.voice.audio.ProviderAudioProfileOption("openai", "OpenAI"))
        val a = ProviderAccountRow("one","openai","same","api_key","openai",true,1,1,"ready",null,null)
        val b = a.copy(accountId="two")
        val options = voiceAccountOptions(profiles, listOf(a, b, a.copy(accountId="off",enabled=false),a.copy(executionBindingId="other")))
        assertEquals(listOf("account.one", "account.two"), options.map { it.value })
        assertEquals(2, options.map { it.label }.distinct().size)
        assertEquals(options, voiceAccountOptions(profiles, listOf(b, a)).reversed())
    }

    @Test
    fun automaticPreviewUsesEachSessionCapabilityIndependently() {
        val provider = com.lingxi.code.voice.audio.ProviderAudioCapability(
            true, "ready", null, "profile", "example", "asr", listOf("asr"),
        )
        val capability = VoiceSettingsCapabilityResolver.resolve(
            AudioConfigurationV4(), platformSnapshot(recognizerAvailable = false),
            input = provider, output = provider.copy(readiness = "needs_configuration"),
        )
        assertEquals(AudioSource.PROVIDER, capability.recognitionRoute?.effective?.source)
        assertEquals(AudioSource.SYSTEM, capability.speechRoute?.effective?.source)
        assertTrue(capability.blockingIssues.isEmpty())
    }

    @Test
    fun explicitOfflineRecognitionRequiresItsInstalledCompatibleModel() {
        val capability = VoiceSettingsCapabilityResolver.resolve(
            preferences = AudioConfigurationV4(
                recognition = AudioRecognitionPreference(source = AudioSource.OFFLINE),
                language = "zh-CN",
            ),
            platform = platformSnapshot(recognizerAvailable = true),
        )

        assertEquals("unavailable", capability.effectiveRecognitionBackend)
        assertEquals(AudioReadiness.UNAVAILABLE, capability.recognitionReadiness)
        assertTrue(capability.blockingIssues.contains(VoiceBlockingIssue.OfflineRecognitionModelRequired))
    }

    @Test
    fun explicitUnknownOfflineVoiceRemainsUnavailableInsteadOfFallingBack() {
        val voice = AudioVoiceSelection(AudioSource.OFFLINE, "missing", "sherpa.kitten-nano-en")
        val capability = VoiceSettingsCapabilityResolver.resolve(
            preferences = AudioConfigurationV4(
                speech = AudioSpeechPreference(
                    source = AudioSource.OFFLINE,
                    offlineModelId = voice.modelId,
                    voice = voice,
                ),
                language = "en-US",
            ),
            platform = platformSnapshot(
                modelStates = mapOf("sherpa.kitten-nano-en" to ModelState.Ready),
            ),
        )

        assertEquals(voice, capability.requestedVoice?.selection)
        assertEquals(null, capability.effectiveVoice)
        assertTrue(capability.blockingIssues.contains(VoiceBlockingIssue.RequestedVoiceUnavailable))
    }

    @Test
    fun missingRecognitionShowsSetupBeforeRequestingMicrophonePermission() {
        val platform = platformSnapshot(
            microphonePermission = VoicePermissionStatus.Unknown,
            recognizerAvailable = false,
        )
        val unavailable = VoiceSettingsCapabilityResolver.resolve(AudioConfigurationV4(), platform)
        assertEquals(AudioReadiness.UNAVAILABLE, unavailable.recognitionReadiness)
        val readyProvider = com.lingxi.code.voice.audio.ProviderAudioCapability(
            true, "ready", null, "session", "example", "asr", listOf("asr"),
        )
        val available = VoiceSettingsCapabilityResolver.resolve(AudioConfigurationV4(), platform, input = readyProvider)
        assertEquals(AudioReadiness.PERMISSION_REQUIRED, available.recognitionReadiness)
    }

    @Test
    fun microphoneDenialDoesNotHidePlaybackVoiceSupport() {
        val capability = VoiceSettingsCapabilityResolver.resolve(
            preferences = AudioConfigurationV4(language = "en-US"),
            platform = platformSnapshot(
                microphonePermission = VoicePermissionStatus.Denied,
                recognizerAvailable = true,
            ),
        )

        assertEquals(AudioReadiness.PERMISSION_REQUIRED, capability.recognitionReadiness)
        assertEquals(AudioReadiness.AVAILABLE, capability.speechReadiness)
        assertTrue(capability.blockingIssues.contains(VoiceBlockingIssue.MicrophonePermissionRequired))
        assertFalse(capability.systemVoiceOptions.isEmpty())
    }

    private fun platformSnapshot(
        microphonePermission: VoicePermissionStatus = VoicePermissionStatus.Granted,
        recognizerAvailable: Boolean = true,
        modelStates: Map<String, ModelState> = emptyMap(),
    ) = VoicePlatformSnapshot(
        localeTag = "en-US",
        microphonePermission = microphonePermission,
        platformRecognizerAvailable = recognizerAvailable,
        systemVoices = listOf(
            VoiceOption(
                id = "system:default",
                label = "System default",
                languageTag = "en-US",
                source = VoiceOptionSource.System,
                familyId = "system",
                isDefault = true,
                selection = AudioVoiceSelection(AudioSource.SYSTEM, "default"),
            ),
            VoiceOption(
                id = "system:android-en-1",
                label = "Android English 1",
                languageTag = "en-US",
                source = VoiceOptionSource.System,
                familyId = "system",
                selection = AudioVoiceSelection(AudioSource.SYSTEM, "android-en-1"),
            ),
        ),
        defaultSystemVoiceId = "default",
        modelStates = modelStates,
    )
}
