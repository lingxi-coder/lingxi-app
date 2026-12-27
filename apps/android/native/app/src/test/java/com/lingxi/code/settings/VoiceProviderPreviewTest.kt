package com.lingxi.code.settings

import com.lingxi.code.voice.AudioSetupGuidance
import com.lingxi.code.voice.setupGuidance
import com.lingxi.code.voice.audio.AudioAccountIssue
import com.lingxi.code.voice.audio.AudioCloudBinding
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioReadiness
import com.lingxi.code.voice.audio.AudioRecognitionPreference
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.AudioSpeechPreference
import com.lingxi.code.voice.audio.ProviderAudioCapability
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Test

class VoiceProviderPreviewTest {
    private val a = ProviderAccountRow("a", "test", "A", "api_key", "test", true, 1, 1, "quota_exhausted", null, 100)
    private val b = a.copy(accountId = "b", status = "ready", cooldownUntilMs = null)
    private val accounts = ProviderAccountsState(storeScope = "home", loaded = true, accounts = listOf(a, b))
    private fun scope(id: String, generation: Int = 1) =
        """{"store_scope":"home","account_id":"$id","identity_generation":$generation}"""
    private val blocked = ProviderAudioCapability(true, "ready", null, "account.a", "test", "asr", listOf("asr"),
        accountIssue = AudioAccountIssue.Quota, accountScope = scope("a"))
    private val ready = blocked.copy(profileId = "account.b", accountIssue = null, accountScope = scope("b"))
    private fun config(id: String?, source: AudioSource = AudioSource.PROVIDER) = AudioConfigurationV4(
        recognition = AudioRecognitionPreference(source, cloud = id?.let { AudioCloudBinding("explicit_profile", it) } ?: AudioCloudBinding()),
    )
    private fun selection(id: String?, directory: ProviderAccountsState = accounts, session: VoiceProbeSession? = null) =
        VoiceProviderSelection("recognition", config(id), directory, session)

    @Test fun confirmedPoolAccountFencesLateFailuresAndKeepsCatalog() {
        val pool = selection("test")
        val first = blocked.copy(profileId = "test")
        val second = ready.copy(profileId = "test")
        assertNotEquals(pool.notice(first, false).key, pool.notice(second, false).key)
        val fixed = selection("account.a")
        for (status in listOf("unsupported", "needs_configuration")) {
            val result = blocked.copy(readiness = status, accountIssue = null)
            assertEquals(result, fixed.resolved(result, 1))
        }
        assertEquals(blocked, fixed.resolved(blocked, 1))
        assertEquals(blocked, fixed.resolved(blocked.copy(accountIssue = null), 1))
        assertTrue(fixed.resolved(blocked.copy(accountIssue = null), 101)!!.available)
    }

    @Test fun knownQuotaAppearsBeforeTapSurvivesUnrelatedHealthAndDisappearsAfterRecovery() {
        val voice = config("account.a")
        val selected = selection("account.a")
        val before = VoiceCapabilitySnapshot(providerRecognition = selected.pending(1))
        val routes = before.noticeRoutes(voice, accounts)
        assertTrue(routes.input.exhausted)
        assertEquals("A", routes.blocked?.name)
        assertTrue(routes.flowBlocked(false))
        assertFalse(routes.flowBlocked(true))
        val other = accounts.copy(accounts = listOf(a, b.copy(status = "needs_auth")))
        val after = before.noticeRoutes(voice, other)
        assertEquals(routes.input, after.input)
        val restored = before.copy(providerRecognition = blocked.copy(accountIssue = null),
            recognitionReadiness = AudioReadiness.AVAILABLE).noticeRoutes(voice, accounts)
        for (flow in listOf(false, true)) {
            val initial = VoiceNoticeState()
            assertEquals(AudioSetupGuidance.Quota, initial.visible(routes.blocked))
            val hidden = initial.dismiss(routes.blocked)
            assertNull(hidden.visible(after.blocked))
            val clicked = hidden.request(before.setupGuidance(voice, flow = flow), after.blocked)
            assertEquals(AudioSetupGuidance.Quota, clicked.visible(after.blocked))
            assertNull(clicked.visible(restored.blocked))
            assertEquals(AudioSetupGuidance.Retry, initial.request(AudioSetupGuidance.Retry, null).visible(restored.blocked))
        }
    }

    @Test fun followSessionAndPinnedRoutesFenceTargetsCredentialsAndAutomaticFallback() {
        val session = VoiceProbeSession("one", "test", scope("a"))
        val auto = config(null)
        val capability = VoiceCapabilitySnapshot(voiceSession = session,
            providerRecognition = selection(null, session = session).pending(1))
        val input = capability.noticeRoutes(auto, accounts).input
        assertEquals("A", input.name)
        assertTrue(input.exhausted)
        val target = "owner:team:conversation:editing"
        val healthy = input.copy(exhausted = false)
        val next = capability.copy(voiceSession = session.copy(accountScope = scope("b"))).noticeRoutes(auto, accounts).input
        val replaced = capability.noticeRoutes(auto, accounts.copy(accounts = listOf(a.copy(identityGeneration = 2)))).input
        assertNotEquals(input.key, next.key)
        assertFalse(next.exhausted)
        assertFalse(replaced.exhausted)
        assertNotEquals(input.key, replaced.key)
        assertTrue(com.lingxi.code.teams.TeamVoiceLogic.accepts(target, target, healthy.key, healthy))
        for (changed in listOf(input, next, replaced)) {
            assertFalse(com.lingxi.code.teams.TeamVoiceLogic.accepts(target, target, healthy.key, changed))
        }
        assertFalse(com.lingxi.code.teams.TeamVoiceLogic.accepts(target, "other", healthy.key, healthy))
        val pinned = config("account.a")
        val fixed = capability.copy(providerRecognition = blocked)
        assertEquals(fixed.noticeRoutes(pinned, accounts).input,
            fixed.copy(voiceSession = session.copy(accountScope = scope("b"))).noticeRoutes(pinned, accounts).input)
        val fallback = capability.copy(recognitionReadiness = AudioReadiness.AVAILABLE)
        assertFalse(fallback.noticeRoutes(config(null, AudioSource.AUTOMATIC), accounts).input.exhausted)
    }

    @Test fun speechAndRealtimeBlocksAreSpecificToTheSelectedOperation() {
        val selected = AudioCloudBinding("explicit_profile", "account.a")
        val config = config("account.b").copy(
            speech = AudioSpeechPreference(source = AudioSource.PROVIDER, cloud = selected),
            conversation = com.lingxi.code.voice.audio.AudioConversationPreference(mode = "realtime", cloud = selected),
        )
        val snapshot = VoiceCapabilitySnapshot(providerRecognition = ready, providerSpeech = blocked)
        val speech = snapshot.noticeRoutes(config, accounts)
        assertFalse(speech.input.exhausted)
        assertTrue(speech.flowBlocked(false))
        assertFalse(speech.flowBlocked(true))
        assertEquals("speech", speech.blocked?.key?.kind)
        val realtime = snapshot.copy(providerSpeech = null, providerRealtime = blocked).noticeRoutes(config, accounts)
        assertTrue(realtime.flowBlocked(true))
        assertFalse(realtime.flowBlocked(false))
        assertNull(speech.forFlow(true))
        assertNull(realtime.forFlow(false))
        val direct = VoiceNoticeState().request(AudioSetupGuidance.Quota, null, realtime.realtime)
        assertEquals("A", direct.quota(null)?.name)
        assertEquals(AudioSetupGuidance.Quota, direct.visible(null))
        assertNull(direct.dismiss(null).visible(null))
        assertNull(direct.reconcile(realtime.blocked).visible(null))
        assertEquals("realtime", realtime.blocked?.key?.kind)
        assertNull(snapshot.copy(providerSpeech = blocked.copy(accountIssue = AudioAccountIssue.RateLimited))
            .noticeRoutes(config, accounts).blocked)
    }

    @Test fun serviceFailureBeforeDirectoryConfirmationTracksTheFailedFlowOperationThroughRecovery() {
        val input = config("account.a")
        val both = input.copy(speech = AudioSpeechPreference(source = AudioSource.PROVIDER,
            cloud = AudioCloudBinding("explicit_profile", "account.b")))
        val directory = accounts.copy(accounts = listOf(a, b.copy(displayName = "B")))
        val healthy = VoiceCapabilitySnapshot(providerRecognition = blocked.copy(accountIssue = null), providerSpeech = ready)
        val admitted = healthy.noticeRoutes(both, directory)
        assertNull(admitted.blocked)
        for (output in listOf(false, true)) {
            val route = checkNotNull(admitted.failureForFlow(admitted, native = false, speechFailed = output))
            val failed = VoiceNoticeState().request(AudioSetupGuidance.Quota, null, route)
            assertEquals(if (output) "B" else "A", failed.quota(null)?.name)
            assertEquals(AudioSetupGuidance.Quota, failed.visible(null))
            assertEquals(failed, failed.reconcile(null, admitted))
            val confirmed = healthy.copy(providerRecognition = blocked,
                providerSpeech = ready.copy(accountIssue = AudioAccountIssue.Quota)).noticeRoutes(both, directory)
            val live = failed.reconcile(confirmed.blocked, confirmed)
            assertEquals(AudioSetupGuidance.Quota, live.visible(confirmed.blocked))
            assertNull(live.visible(admitted.blocked))
            val switched = healthy.noticeRoutes(config("account.b"), directory)
            assertNull(switched.failureForFlow(admitted, native = false, speechFailed = output))
            val replaced = healthy.noticeRoutes(both, directory.copy(accounts = directory.accounts.map {
                it.copy(identityGeneration = 2)
            }))
            assertNull(replaced.failureForFlow(admitted, native = false, speechFailed = output))
        }
    }

    @Test fun explicitSwitchAndCredentialReplacementClearBothReadyAndBlockedResultsBeforeNextReply() {
        val first = selection("account.a")
        val second = selection("account.b")
        assertEquals(AudioAccountIssue.Quota, first.pending(1)?.accountIssue)
        assertFalse(first.pending(1)!!.available)
        assertEquals(100L, first.nextDeadline(1))
        assertNull(first.pending(100))
        assertNull(first.nextDeadline(100))
        assertTrue(first.accepts(blocked))
        assertFalse(second.accepts(blocked))
        assertNull(second.pending(1))
        assertTrue(second.accepts(ready))
        assertFalse(first.accepts(ready))
        val replaced = selection("account.a", accounts.copy(accounts = listOf(a.copy(identityGeneration = 2, status = "ready"))))
        assertNull(replaced.pending(1))
        assertFalse(replaced.accepts(blocked))
        assertTrue(replaced.accepts(blocked.copy(accountIssue = null, accountScope = scope("a", 2))))
        assertFalse(selection("account.a", accounts.copy(storeScope = "other")).accepts(blocked))
    }

    @Test fun followSessionRequiresActualSessionAndPinnedScopeEvenIfProfileNameMatches() {
        val owner = VoiceProbeSession("one", "test", scope("a"))
        val first = selection(null, session = owner)
        val next = selection(null, session = owner.copy(id = "two", accountScope = scope("b")))
        val response = blocked.copy(profileId = "test", sessionId = owner.id, sessionAccountScope = owner.accountScope, accountScope = null)
        assertEquals(AudioAccountIssue.Quota, first.pending(1)?.accountIssue)
        assertTrue(first.accepts(response))
        assertFalse(next.accepts(response))
        assertFalse(next.accepts(response.copy(sessionId = "two")))
        assertFalse(next.accepts(response.copy(sessionAccountScope = scope("b"))))
        assertNull(next.pending(1))
        assertNull(selection(null, session = owner.copy(accountScope = "unbound")).pending(1))
        assertNull(selection(null, session = owner.copy(accountScope = scope("a", 2))).pending(1))
        assertNull(selection(null).pending(1))
    }

    @Test fun onlyUnanimousHealthCanProjectAnUnpinnedProviderBlock() {
        val directory = accounts.copy(accounts = listOf(a, b.copy(status = "quota_exhausted")))
        assertEquals(AudioAccountIssue.Quota, selection("test", directory).pending(1)?.accountIssue)
        assertNull(selection("test", directory).pending(100))
        assertNull(selection("test").pending(1))
        assertNull(selection("account.a", session = null, directory = accounts.copy(error = "retry")).pending(1))
        val inconsistent = VoiceProbeSession("one", "account.b", scope("a"))
        assertNull(selection(null, session = inconsistent).pending(1))
    }

    @Test fun localFailureAndAutomaticFallbackIgnoreUnusedCloudPresets() {
        val platform = VoicePlatformSnapshot("en-US", VoicePermissionStatus.Granted, false, emptyList(), "default", emptyMap())
        for (source in listOf(AudioSource.SYSTEM, AudioSource.OFFLINE, AudioSource.AUTOMATIC, AudioSource.PROVIDER)) {
            val voice = config("account.a", source)
            val input = voice.voiceProbeInput("recognition")
            if (source == AudioSource.AUTOMATIC) assertEquals(AudioCloudBinding(), input?.recognition?.cloud)
            if (source == AudioSource.SYSTEM || source == AudioSource.OFFLINE) assertNull(input)
            val live = VoiceSettingsCapabilityResolver.resolve(voice, platform, blocked).copy(providerRecognition = blocked)
            assertEquals(AudioReadiness.UNAVAILABLE, live.recognitionReadiness)
            assertEquals(when (source) {
                AudioSource.PROVIDER -> AudioSetupGuidance.Quota
                AudioSource.SYSTEM -> AudioSetupGuidance.SystemInput
                else -> AudioSetupGuidance.OfflineInput
            }, live.setupGuidance(voice))
        }
        val auto = config("account.a", AudioSource.AUTOMATIC)
        assertEquals(AudioSource.SYSTEM, VoiceSettingsCapabilityResolver.resolve(auto,
            platform.copy(platformRecognizerAvailable = true), blocked).recognitionRoute?.effective?.source)
        val local = config("account.a", AudioSource.SYSTEM)
        assertEquals(AudioSetupGuidance.Permission, VoiceCapabilitySnapshot(providerRecognition = blocked,
            microphonePermission = VoicePermissionStatus.Denied).setupGuidance(local))
    }

    @Test fun flowOnlyConsultsFailedSpeechAndNeverUsesADormantCloudPreset() {
        val live = VoiceCapabilitySnapshot(providerRecognition = blocked, providerSpeech = blocked,
            recognitionReadiness = AudioReadiness.AVAILABLE, speechReadiness = AudioReadiness.UNAVAILABLE)
        val voice = AudioConfigurationV4(speech = AudioSpeechPreference(AudioSource.SYSTEM))
        assertEquals(AudioSetupGuidance.SystemOutput, live.setupGuidance(voice, flow = true))
        val cloud = voice.copy(speech = AudioSpeechPreference(AudioSource.PROVIDER, cloud = AudioCloudBinding("explicit_profile", "account.a")))
        assertEquals(AudioSetupGuidance.Quota, live.setupGuidance(cloud, flow = true))
        assertEquals(AudioSetupGuidance.Configuration, live.setupGuidance(cloud))
        assertEquals(AudioSetupGuidance.Realtime, live.setupGuidance(cloud, realtime = true))
    }

    @Test fun catalogIdentityExcludesHealthButSelectedQuotaAndDeadlineAreImmediate() {
        val healthy = accounts.copy(accounts = listOf(a.copy(status = "ready", cooldownUntilMs = null), b))
        assertEquals(healthy.voiceCatalogAccounts(), accounts.voiceCatalogAccounts())
        assertNull(selection("account.a", healthy).pending(1))
        assertEquals(AudioAccountIssue.Quota, selection("account.a", accounts).pending(1)?.accountIssue)
        assertEquals(100L, selection("account.a", accounts).nextDeadline(1))
        for (changed in listOf(a.copy(identityGeneration = 2), a.copy(enabled = false), a.copy(executionBindingId = "new"))) {
            assertNotEquals(accounts.voiceCatalogAccounts(), accounts.copy(accounts = listOf(changed, b)).voiceCatalogAccounts())
        }
    }

    @Test fun catalogDiscoversOnlyFirstSupportUntilExpandedAndReusesCompletedEntries() = runBlocking {
        for (size in listOf(0, 1, 8, 20)) {
            val profiles = (0 until size).map { "p$it" to "P$it" }
            val catalog = VoiceProfileCatalog(profiles)
            var calls = 0
            var active = 0
            var peak = 0
            val probe: suspend (AudioCloudBinding) -> ProviderAudioCapability = {
                calls++
                peak = maxOf(peak, ++active)
                yield()
                active--
                ready.copy(profileId = it.profileId)
            }
            val kinds = listOf("recognition", "speech", "realtime")
            kinds.forEach { catalog.options(it, false, probe) }
            assertEquals(if (size == 0) 0 else 3, calls)
            assertEquals(profiles.map { it.first }, catalog.options("recognition", true, probe).map { it.profileId })
            assertEquals(if (size == 0) 0 else size + 2, calls)
            val previous = calls
            catalog.options("recognition", true, probe)
            assertEquals(previous, calls)
            assertTrue(peak <= 3)
            if (size >= 8) assertEquals(3, peak)
        }
    }

    @Test fun cancellingBlockedCatalogDoesNotDelayKnownQuotaOrCacheAnIncompleteDiscovery() = runBlocking {
        val catalog = VoiceProfileCatalog(listOf("test" to "Test"))
        val started = CompletableDeferred<Unit>()
        val waiting = CompletableDeferred<ProviderAudioCapability>()
        val task = launch {
            catalog.options("recognition", true) {
                started.complete(Unit)
                waiting.await()
            }
        }
        started.await()
        assertEquals(AudioAccountIssue.Quota, selection("account.a").pending(1)?.accountIssue)
        task.cancelAndJoin()
        assertEquals(1, catalog.options("recognition", true) { ready.copy(profileId = "test") }.size)
    }
}
