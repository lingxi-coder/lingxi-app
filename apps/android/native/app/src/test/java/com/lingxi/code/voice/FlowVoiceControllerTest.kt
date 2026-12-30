package com.lingxi.code.voice

import com.lingxi.code.settings.VersionedAudioConfiguration
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioOwnerKey
import com.lingxi.code.voice.audio.DeviceAudioErrorKind
import com.lingxi.code.voice.audio.DeviceAudioOperation
import com.lingxi.code.voice.audio.DeviceAudioResult
import com.lingxi.code.voice.audio.DeviceAudioRoutePolicy
import com.lingxi.code.voice.audio.RealtimeSpeechCallbacks
import com.lingxi.code.voice.audio.RealtimeSpeechSession
import com.lingxi.code.voice.audio.NavigationDrainingRealtimeSession
import com.lingxi.code.voice.audio.VoiceSpeechPlayer
import com.lingxi.code.conversation.AutomaticReplySpeechGate
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FlowVoiceControllerTest {
    @Test fun setupPanelCannotRequestPermissionOrListenAndRepairRequiresANewTap() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        service.onListenOpened = { it.ready() }
        var granted = false
        val flow = FlowVoiceController(service, { granted }, { error("setup cannot ask for permission") },
            UnconfinedTestDispatcher(testScheduler))
        val unexpectedSend: (String) -> Unit = { error("unexpected transcript") }
        flow.requestOpen(AudioSetupGuidance.Realtime, realtime = true)
        flow.openIfRequested(unexpectedSend, {})
        flow.listen(unexpectedSend, {})
        flow.ensureListening(unexpectedSend, {})
        assertEquals(AudioSetupGuidance.Realtime, flow.state.value.configurationRequired)
        assertFalse(flow.state.value.acceptsOrbTap)
        assertTrue(flow.state.value.realtime)
        assertTrue(service.operations.isEmpty())
        assertFalse(flow.hasAudioWork())

        flow.updateSetup(null, realtime = false)
        flow.openIfRequested(unexpectedSend, {})
        advanceTimeBy(1_000)
        assertTrue(service.operations.isEmpty())
        assertTrue(flow.state.value.acceptsOrbTap)
        granted = true
        flow.listen(unexpectedSend, {})
        assertEquals(OrbPhase.Listening, flow.state.value.phase)
        flow.dispose()
    }

    @Test fun remountingAfterNavigationNeverStartsANewCapture() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        service.onListenOpened = { it.ready() }
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        flow.requestOpen()
        flow.openIfRequested({}, {})
        assertEquals(1, service.sessions.size)
        flow.navigationAway()
        flow.openIfRequested({}, {})
        assertTrue(service.sessions.single().cancelled)
        flow.requestOpen()
        flow.pause()
        flow.openIfRequested({}, {})
        assertEquals(1, service.sessions.size)
        flow.dispose()
    }

    @Test fun losingForegroundStopsActiveInputButDoesNotDismissTheSystemPermissionRequest() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        service.onListenOpened = { it.ready() }
        var granted = false
        val flow = FlowVoiceController(service, { granted }, {}, UnconfinedTestDispatcher(testScheduler))
        flow.ensureListening({}, {})
        flow.onForegroundLost()
        granted = true
        flow.onMicrophonePermissionResult(true)
        assertEquals(OrbPhase.Listening, flow.state.value.phase)
        flow.onForegroundLost()
        assertTrue(service.sessions.single().cancelled)
        assertEquals(OrbPhase.Idle, flow.state.value.phase)
        flow.openIfRequested({}, {})
        assertEquals(1, service.sessions.size)
        flow.dispose()
    }

    @Test fun standardLimitStartsOnReadyAndFinalizesWithTheLastCaption() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        service.onListenOpened = {}
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler), inputLimitSeconds = { 15 })
        val sent = mutableListOf<String>()
        flow.ensureListening(sent::add, {})
        val session = service.sessions.single()
        advanceTimeBy(16_000)
        assertFalse(session.stopRequested)
        session.ready()
        session.partial("preview")
        assertEquals("preview", flow.state.value.userCaption)
        advanceTimeBy(15_000)
        runCurrent()
        assertTrue(session.stopRequested)
        assertTrue(flow.state.value.isFinalizing)
        session.partial("late")
        assertEquals("preview", flow.state.value.userCaption)
        session.finish("final")
        assertEquals(listOf("final"), sent)
        flow.dispose()
    }

    @Test fun realtimeTurnDoesNotInheritTheStandardLimit() = runTest {
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(
            mode = "realtime", interaction = "turn_based",
        ))
        val service = FakeFlowAudioService(VersionedAudioConfiguration(config, 2L))
        service.onListenOpened = { it.ready() }
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler), inputLimitSeconds = { 15 })
        flow.ensureListening({}, {})
        advanceTimeBy(15_001)
        assertFalse(service.sessions.single().stopRequested)
        flow.dispose()
    }

    @Test fun completedForegroundReplyReopensAfter350msAndLosingFocusStopsTheNewMic() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        val sent = mutableListOf<String>()
        flow.bindForeground(ForegroundFlow({ true }, sent::add) { error("must not cancel the turn") })
        flow.ensureListening(sent::add, {})
        service.onListenOpened = { it.ready() }
        flow.updateReply("answer", streaming = false)
        advanceTimeBy(349)
        assertTrue(flow.state.value.pendingRelisten)
        assertFalse(flow.state.value.acceptsOrbTap)
        assertEquals(1, service.sessions.size)
        advanceTimeBy(1)
        runCurrent()
        assertEquals(2, service.sessions.size)
        assertEquals(OrbPhase.Listening, flow.state.value.phase)
        flow.bindForeground(null)
        assertTrue(service.sessions.last().cancelled)
        service.sessions.last().finish("late")
        assertEquals(listOf("recognized"), sent)
        flow.dispose()
    }

    @Test fun noAutomaticMicAfterCloseNavigationFailureRouteChangeOrLostForeground() = runTest {
        for (reason in listOf("close", "navigation", "playback", "empty", "config", "setup", "focus", "permission", "busy", "model")) {
            var permitted = true
            var available = true
            val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
            val flow = FlowVoiceController(service, { permitted }, { error("no permission prompt") }, UnconfinedTestDispatcher(testScheduler))
            flow.updateSessionBinding("a", "profile")
            flow.bindForeground(ForegroundFlow({ available }, {}, {}))
            flow.ensureListening({}, {})
            if (reason == "playback") {
                service.speechFailure = com.lingxi.code.voice.audio.DeviceAudioError(DeviceAudioErrorKind.Unavailable, "failed")
            }
            flow.updateReply(if (reason == "empty") "" else "answer", streaming = false)
            advanceTimeBy(300)
            when (reason) {
                "close" -> flow.close()
                "navigation" -> flow.navigationAway()
                "config" -> service.snapshot = service.snapshot.copy(revision = 2L)
                "setup" -> flow.updateSetup(AudioSetupGuidance.Configuration, realtime = false)
                "focus" -> {
                    flow.bindForeground(null)
                    flow.bindForeground(ForegroundFlow({ true }, {}, {}))
                }
                "permission" -> permitted = false
                "busy" -> available = false
                "model" -> flow.updateSessionBinding("b", "profile")
            }
            advanceTimeBy(500)
            assertFalse(reason, flow.state.value.pendingRelisten)
            assertEquals(reason, 1, service.sessions.size)
            flow.dispose()
        }
    }

    @Test fun realtimeCloseFencesLateDuplexEvents() = runTest {
        val lane = com.lingxi.code.voice.audio.AudioInteraction()
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(
            mode = "realtime", interaction = "interruptible",
        ))
        val service = FakeFlowAudioService(VersionedAudioConfiguration(config, 1L))
        service.onListenOpened = { it.ready() }
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler), interactions = lane)
        flow.listen({}) {}
        runCurrent()
        val callbacks = checkNotNull(service.agentCallbacks)
        callbacks.onClosed()
        callbacks.onPlayback(true)
        callbacks.onAgentTurnStarted()
        callbacks.onTranscript("late", false, true)
        runCurrent()
        assertEquals(OrbPhase.Idle, flow.state.value.phase)
        assertFalse(flow.state.value.didSend)
        checkNotNull(lane.acquire()).release()
        flow.dispose()
    }

    @Test fun cancelledOpenDrainsAndIgnoresLateTranscripts() = runTest {
        val lane = com.lingxi.code.voice.audio.AudioInteraction()
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        service.onListenOpened = {
            service.drain = CompletableDeferred()
            throw kotlinx.coroutines.CancellationException("stale open")
        }
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler), Mutex(), lane)
        flow.listen({ error("stale transcript") }) {}
        runCurrent()
        assertEquals(OrbPhase.Idle, flow.state.value.phase)
        assertEquals(DeviceAudioErrorKind.Cancelled, flow.state.value.error?.kind)
        assertTrue(lane.acquire() == null)
        service.sessions.single().finish("late")
        service.drain!!.complete(Unit)
        runCurrent()
        checkNotNull(lane.acquire()).release()
        flow.dispose()
    }

    @Test fun flowReservesThroughThinkingAndDoesNotReportListeningBeforeReady() = runTest {
        val lane = com.lingxi.code.voice.audio.AudioInteraction()
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        service.onListenOpened = {}
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler), interactions = lane)
        val clip = checkNotNull(lane.acquire())
        flow.listen({}) {}
        assertEquals(DeviceAudioErrorKind.Busy, flow.state.value.error?.kind)
        assertTrue(service.sessions.isEmpty())
        clip.release()
        flow.listen({}) {}
        runCurrent()
        assertEquals(OrbPhase.Starting, flow.state.value.phase)
        val input = service.sessions.single()
        input.ready()
        assertEquals(OrbPhase.Listening, flow.state.value.phase)
        input.finish("question")
        runCurrent()
        assertEquals(OrbPhase.Thinking, flow.state.value.phase)
        assertTrue(lane.acquire() == null)
        flow.updateReply("answer", streaming = false)
        runCurrent()
        assertEquals(1, service.operations.filterIsInstance<DeviceAudioOperation.Speak>().size)
        checkNotNull(lane.acquire()).release()
        flow.dispose()
    }

    @Test fun closeHoldsTheClaimUntilNativeCleanupAndCannotEndTheReplacement() = runTest {
        val lane = com.lingxi.code.voice.audio.AudioInteraction()
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        service.onListenOpened = { it.ready() }
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler), Mutex(), lane)
        flow.listen({}) {}
        runCurrent()
        service.drain = CompletableDeferred()
        flow.close()
        runCurrent()
        assertTrue(lane.acquire() == null)
        flow.listen({}) {}
        assertEquals(DeviceAudioErrorKind.Busy, flow.state.value.error?.kind)
        service.drain!!.complete(Unit)
        runCurrent()
        flow.listen({}) {}
        runCurrent()
        assertEquals(2, service.sessions.size)
        assertFalse(service.sessions.last().cancelled)
        assertEquals(OrbPhase.Listening, flow.state.value.phase)
        flow.dispose()
    }

    @Test fun interruptibleFlowOwnsBothDirectionsUntilClose() = runTest {
        val lane = com.lingxi.code.voice.audio.AudioInteraction()
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(
            mode = "realtime", interaction = "interruptible",
        ))
        val service = FakeFlowAudioService(VersionedAudioConfiguration(config, 1L))
        service.onListenOpened = { it.ready() }
        val flow = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler), interactions = lane)
        flow.listen({}) {}
        runCurrent()
        flow.stopListening()
        assertFalse(service.sessions.single().stopRequested)
        val callbacks = checkNotNull(service.agentCallbacks)
        callbacks.onAgentTurnStarted()
        assertFalse(flow.state.value.acceptsOrbTap)
        flow.listen({}) { error("duplex must not restart") }
        callbacks.onPlayback(true)
        assertFalse(flow.state.value.acceptsOrbTap)
        flow.listen({}) { error("duplex must not restart") }
        assertEquals(1, service.sessions.size)
        assertFalse(service.sessions.single().cancelled)
        callbacks.onAgentTurnCompleted()
        callbacks.onPlayback(true)
        assertEquals(OrbPhase.Speaking, flow.state.value.phase)
        assertTrue(lane.acquire() == null)
        callbacks.onPlayback(false)
        assertEquals(OrbPhase.Listening, flow.state.value.phase)
        assertTrue(lane.acquire() == null)
        flow.close()
        runCurrent()
        checkNotNull(lane.acquire()).release()
        flow.dispose()
    }

    @Test fun rejectedVoiceSubmissionFinishesOnlyItsOwnListenGeneration() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 1L))
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        var firstGeneration = 0L
        val recognized = mutableListOf<String>()
        controller.listen({ text ->
            recognized += text
            firstGeneration = controller.submissionGeneration()
            controller.rejectSubmission(firstGeneration)
        }) {}
        runCurrent()
        assertEquals(listOf("recognized"), recognized)
        assertEquals(OrbPhase.Idle, controller.state.value.phase)

        controller.listen({ recognized += it }) {}
        runCurrent()
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        controller.rejectSubmission(firstGeneration)
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        controller.rejectSubmission(controller.submissionGeneration())
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
        controller.dispose()
    }
    @Test
    fun explicitFlowInputWaitsForHiddenAutomaticSpeechToDrainAndPreservesItsQueuedReply() = runTest {
        var flowVisible = false
        val gate = AutomaticReplySpeechGate { flowVisible }
        gate.configure(enabled = true, foreground = true)
        val admission = Mutex()
        val cleanup = CompletableDeferred<Unit>()
        val spoken = mutableListOf<String>()
        suspend fun speak(owner: AudioOwnerKey, operation: DeviceAudioOperation): DeviceAudioResult = when (operation) {
            is DeviceAudioOperation.Speak -> {
                spoken += operation.text
                if (operation.text == "first") {
                    try { awaitCancellation() } finally { withContext(NonCancellable) { cleanup.await() } }
                }
                DeviceAudioResult.PlaybackCompleted(1)
            }
            DeviceAudioOperation.EndOwner -> DeviceAudioResult.OwnerEnded
            else -> error("unexpected operation")
        }
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val lane = com.lingxi.code.voice.audio.AudioInteraction()
        val playerA = VoiceSpeechPlayer(::speak, admission, dispatcher, lane)
        playerA.speakAsync("first", automatic = true, awaitStart = gate::awaitStart, mayStart = gate::mayStart)
        playerA.speakAsync("queued", automatic = true, awaitStart = gate::awaitStart, mayStart = gate::mayStart)
        runCurrent()
        assertEquals(listOf("first"), spoken)

        val serviceB = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 1L))
        serviceB.onListenOpened = { it.ready() }
        val flowB = FlowVoiceController(serviceB, { true }, {}, dispatcher, admission, lane)
        flowVisible = true
        gate.signal()
        playerA.yieldAutomaticPlayback()
        flowB.ensureListening({}, {})
        runCurrent()
        assertTrue(serviceB.sessions.isEmpty()) // cleanup still owns device admission
        assertEquals(OrbPhase.Starting, flowB.state.value.phase)
        assertTrue(lane.acquire() == null)
        assertTrue(playerA.hasAudioWork())

        cleanup.complete(Unit)
        runCurrent()
        assertEquals(1, serviceB.sessions.size)
        assertEquals(listOf("first"), spoken)
        flowB.pause()
        flowVisible = false
        gate.signal()
        runCurrent()
        assertEquals(listOf("first", "queued"), spoken)
        flowB.dispose()
        playerA.dispose()
    }

    @Test
    fun permissionGrantResumesThePendingListen() = runTest {
        var permissionGranted = false
        var requestCount = 0
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 40L))
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { permissionGranted },
            requestMicrophonePermission = { requestCount += 1 },
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        assertEquals(1, requestCount)
        assertEquals(OrbPhase.Starting, controller.state.value.phase)
        assertTrue(controller.state.value.error == null)
        assertTrue(service.listenOperations.isEmpty())

        permissionGranted = true
        controller.onMicrophonePermissionResult(granted = true)
        runCurrent()

        assertEquals(listOf("recognized"), sent)
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        assertEquals(1, service.listenOperations.size)
        controller.dispose()
    }

    @Test
    fun permissionFailureReleasesTheInteractionWithoutOpeningInput() = runTest {
        val lane = com.lingxi.code.voice.audio.AudioInteraction()
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 1L))
        val controller = FlowVoiceController(service, { false }, {}, UnconfinedTestDispatcher(testScheduler), interactions = lane)
        controller.listen({}) {}
        assertTrue(lane.acquire() == null)
        controller.onMicrophonePermissionResult(false)
        assertEquals(DeviceAudioErrorKind.PermissionDenied, controller.state.value.error?.kind)
        checkNotNull(lane.acquire()).release()
        controller.updatePermissionRequest { error("permission launcher unavailable") }
        controller.listen({}) {}
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
        checkNotNull(lane.acquire()).release()
        assertTrue(service.sessions.isEmpty())
        controller.dispose()
    }

    @Test
    fun permissionGrantAfterPauseDoesNotStartAStaleListen() = runTest {
        var permissionGranted = false
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 40L))
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { permissionGranted },
            requestMicrophonePermission = {},
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        controller.pause()
        permissionGranted = true
        controller.onMicrophonePermissionResult(granted = true)
        runCurrent()

        assertTrue(sent.isEmpty())
        assertTrue(service.listenOperations.isEmpty())
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
        controller.dispose()
    }

    @Test
    fun restoringOverlayDoesNotCancelTheOwnersAdmittedTurnAfterPermission() = runTest {
        var permissionGranted = false
        var cancellations = 0
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 40L))
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(service, { permissionGranted }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.ensureListening({}, { cancellations++ })
        permissionGranted = true
        controller.onMicrophonePermissionResult(true)
        runCurrent()
        assertEquals(0, cancellations)
        assertEquals(1, service.sessions.size)
        controller.dispose()
    }

    @Test
    fun stoppingRealtimeListenReturnsItsFinalTranscriptAndPreservesPinnedConfiguration() = runTest {
        val snapshot = VersionedAudioConfiguration(AudioConfigurationV4(language = "en-US"), revision = 41L)
        val service = FakeFlowAudioService(snapshot)
        service.onListenOpened = { session ->
            session.ready()
            session.onStop = { session.finish("kept transcript") }
        }
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { true },
            requestMicrophonePermission = {},
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        runCurrent()
        controller.stopListening()

        assertEquals(listOf("kept transcript"), sent)
        assertEquals("kept transcript", controller.state.value.userCaption)
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        assertTrue(!controller.state.value.isFinalizing)
        assertTrue(service.sessions.single().stopRequested)
        val listen = service.listenOperations.single()
        assertEquals(snapshot.configuration, listen.configuration)
        assertEquals(snapshot.revision, listen.configurationRevision)
        controller.dispose()
    }

    @Test
    fun stopRequestedBeforeSessionAdmissionStopsItAsSoonAsItOpens() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 44L))
        val admission = CompletableDeferred<RealtimeSpeechSession>()
        service.pendingAdmission = admission
        service.onListenOpened = { session ->
            session.ready()
            session.onStop = { session.finish("early-stop transcript") }
        }
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { true },
            requestMicrophonePermission = {},
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        runCurrent()
        controller.stopListening()
        assertTrue(controller.state.value.isFinalizing)

        admission.complete(service.sessions.single())
        runCurrent()

        assertTrue(service.sessions.single().stopRequested)
        assertEquals(listOf("early-stop transcript"), sent)
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        controller.dispose()
    }

    @Test
    fun realtimeListenErrorIsSurfacedWithoutSendingATranscript() = runTest {
        val snapshot = VersionedAudioConfiguration(AudioConfigurationV4(), revision = 42L)
        val service = FakeFlowAudioService(snapshot)
        service.onListenOpened = { session ->
            session.ready()
            session.fail("audio_io_unavailable", "Microphone is busy.")
        }
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { true },
            requestMicrophonePermission = {},
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        runCurrent()

        assertTrue(sent.isEmpty())
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
        assertEquals(DeviceAudioErrorKind.Unavailable, controller.state.value.error?.kind)
        assertEquals("Microphone is busy.", controller.state.value.error?.message)
        assertFalse(controller.state.value.failedDuringSpeech)
        assertEquals(snapshot.revision, controller.state.value.configurationRevision)
        controller.dispose()
    }

    @Test
    fun lateCallbacksFromReplacedListenAreIgnored() = runTest {
        val snapshot = VersionedAudioConfiguration(AudioConfigurationV4(), revision = 43L)
        val service = FakeFlowAudioService(snapshot)
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { true },
            requestMicrophonePermission = {},
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        runCurrent()
        val staleSession = service.sessions.single()
        controller.listen(sent::add) {}
        runCurrent()
        val currentSession = service.sessions.last()

        staleSession.finish("stale transcript")
        assertTrue(sent.isEmpty())
        assertEquals(OrbPhase.Listening, controller.state.value.phase)

        currentSession.finish("current transcript")
        assertEquals(listOf("current transcript"), sent)
        assertEquals("current transcript", controller.state.value.userCaption)
        controller.dispose()
    }

    @Test
    fun pauseCancelsRealtimeListenAndIgnoresItsLateTranscript() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 45L))
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { true },
            requestMicrophonePermission = {},
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        runCurrent()
        val session = service.sessions.single()
        controller.pause()

        assertTrue(session.cancelled)
        session.finish("late after pause")
        assertTrue(sent.isEmpty())
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
    }

    @Test
    fun localReplySpeaksOnlyStablePrefixAndUnspokenSuffix() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 11L))
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.listen({}) {}
        runCurrent()
        val first = "这是第一句话。"
        controller.updateReply(first + "第二", true)
        runCurrent()
        fun spoken() = service.operations.filterIsInstance<DeviceAudioOperation.Speak>().map { it.text }
        assertEquals(listOf(first), spoken())
        controller.updateReply(first + "第二句话", true)
        controller.updateReply(first + "第二句话", false)
        runCurrent()
        assertEquals(listOf(first, "第二句话"), spoken())
        controller.listen({}) {}
        runCurrent()
        controller.updateReply(first, true)
        controller.updateReply("完全重写的答案", false)
        runCurrent()
        assertEquals(listOf(first, "第二句话", first), spoken())
        controller.dispose()
    }

    @Test
    fun holdsUnfinishedMarkdownAndDoesNotReadCodeOrUrls() {
        assertEquals(null, firstStableSentence("这是一个链接 [静音。"))
        assertEquals(null, firstStableSentence("The value is 3.14"))
        assertEquals("中文问答的第一句。", firstStableSentence("中文问答的第一句。下一句"))
        assertEquals("文档", plainSpeechText("[文档](https://example.org) ```hidden```"))
    }

    @Test
    fun speechFailureRetainsOperationAfterReturningToIdleAndClearsOnNewListen() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 1L))
        service.speechFailure = com.lingxi.code.voice.audio.DeviceAudioError(DeviceAudioErrorKind.Unavailable, "quota_exhausted")
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.listen({}) {}
        runCurrent()
        controller.updateReply("Reply.", streaming = false)
        runCurrent()
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
        assertEquals("quota_exhausted", controller.state.value.error?.message)
        assertTrue(controller.state.value.failedDuringSpeech)
        controller.listen({}) {}
        runCurrent()
        assertFalse(controller.state.value.failedDuringSpeech)
        controller.dispose()
    }

    @Test
    fun localReplyCannotTurnIntoPaidSegmentsWhenProviderBecomesAvailable() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), revision = 1L))
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.listen({}) {}
        runCurrent()
        controller.updateReply("第一句已经结束。接下来", streaming = true)
        runCurrent()
        assertEquals(1, service.speechPolicies.size)
        service.providerReady = true
        controller.updateReply("第一句已经结束。接下来说第二句。", streaming = false)
        runCurrent()
        assertEquals(List(2) { DeviceAudioRoutePolicy.HOST_CONFIGURED_LOCAL_ONLY }, service.speechPolicies)
        controller.listen({}) {}
        runCurrent()
        controller.updateReply("同一条回复。接下来", streaming = true)
        runCurrent()
        assertEquals(2, service.speechPolicies.size)
        controller.updateReply("同一条回复。接下来说第二句。", streaming = false)
        runCurrent()
        assertEquals(3, service.speechPolicies.size)
        assertEquals(DeviceAudioRoutePolicy.DEFAULT, service.speechPolicies.last())
        controller.dispose()
    }

    @Test
    fun interactionPinsListenConfigurationThroughReplyAndRefreshesNextListen() = runTest {
        val first = VersionedAudioConfiguration(
            configuration = AudioConfigurationV4(language = "en-US", rate = 0.8, autoPlayReplies = false),
            revision = 31L,
        )
        val second = VersionedAudioConfiguration(
            configuration = AudioConfigurationV4(language = "fr-FR", rate = 1.4, autoPlayReplies = true),
            revision = 32L,
        )
        val service = FakeFlowAudioService(first)
        val controller = FlowVoiceController(
            audioService = service,
            hasMicrophonePermission = { true },
            requestMicrophonePermission = {},
            dispatcher = UnconfinedTestDispatcher(testScheduler),
        )
        val sent = mutableListOf<String>()

        controller.listen(sent::add) {}
        runCurrent()
        assertEquals(listOf("recognized"), sent)
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        assertEquals(31L, controller.state.value.configurationRevision)

        service.snapshot = second
        controller.updateReply("reply", streaming = true)
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        assertEquals("reply", controller.state.value.assistantCaption)
        assertTrue(service.operations.none { it is DeviceAudioOperation.Speak })
        controller.updateReply("reply", streaming = false)
        runCurrent()

        val firstListen = service.listenOperations.single()
        val reply = service.operations.filterIsInstance<DeviceAudioOperation.Speak>().single()
        assertEquals(first.configuration, firstListen.configuration)
        assertEquals(first.configuration, reply.configuration)
        assertEquals(OrbPhase.Idle, controller.state.value.phase)

        controller.listen(sent::add) {}
        runCurrent()
        val listens = service.listenOperations
        assertEquals(2, listens.size)
        assertEquals(second.configuration, listens.last().configuration)
        assertEquals(32L, controller.state.value.configurationRevision)
        assertTrue(service.owners.all { it.kind == AudioOwnerKey.Kind.Ui && it.id.startsWith("flow-mode-") })
        controller.dispose()
    }

    @Test
    fun changingProfileWithTheSameModelCancelsNativeRealtimeAndSuppressesLateTranscript() = runTest {
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(mode = "realtime"))
        val service = FakeFlowAudioService(VersionedAudioConfiguration(config, 50L))
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        val sent = mutableListOf<String>()
        controller.updateSessionBinding("shared-model", "profile-a")
        controller.listen(sent::add) {}
        runCurrent()
        val session = service.sessions.single()
        controller.updateSessionBinding("shared-model", "profile-a")
        assertTrue(!session.cancelled)
        controller.updateSessionBinding("shared-model", "profile-b")
        session.finish("late old profile")
        runCurrent()
        assertTrue(session.cancelled)
        assertTrue(sent.isEmpty())
        assertEquals("", controller.state.value.userCaption)
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
        controller.dispose()
    }

    @Test
    fun changingModelCancelsActiveAgentFlowListen() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 51L))
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.updateSessionBinding("model-a", "profile")
        controller.listen({}) {}
        runCurrent()
        controller.updateSessionBinding("model-b", "profile")
        runCurrent()
        assertTrue(service.sessions.single().cancelled)
        assertEquals(OrbPhase.Idle, controller.state.value.phase)
        controller.dispose()
    }

    @Test
    fun changingProfileDrainsAlreadyAdmittedRealtimeWork() = runTest {
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(mode = "realtime"))
        val service = FakeFlowAudioService(VersionedAudioConfiguration(config, 51L))
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.updateSessionBinding("model", "profile-a")
        controller.listen({}) {}
        runCurrent()
        val session = service.sessions.single()
        checkNotNull(service.agentCallbacks).onAgentTurnStarted()
        controller.updateSessionBinding("model", "profile-b")
        assertTrue(session.navigationRequested)
        assertFalse(session.cancelled)
        session.finish("completed")
        controller.dispose()
    }

    @Test
    fun navigationPreservesFinalizingOrdinaryVoiceAndItsReply() = runTest {
        val service = FakeFlowAudioService(VersionedAudioConfiguration(AudioConfigurationV4(), 52L))
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        val sent = mutableListOf<String>()
        controller.listen(sent::add) {}
        runCurrent()
        val session = service.sessions.single()
        controller.stopListening()
        controller.navigationAway()
        assertFalse(session.cancelled)
        session.finish("finish on original owner")
        runCurrent()
        assertEquals(listOf("finish on original owner"), sent)
        controller.updateReply("original reply", streaming = false)
        runCurrent()
        assertEquals("original reply", service.operations.filterIsInstance<DeviceAudioOperation.Speak>().single().text)
        controller.dispose()
    }

    @Test
    fun realtimeNavigationHoldsDeviceAdmissionUntilOldOwnerCloses() = runTest {
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(mode = "realtime"))
        val firstService = FakeFlowAudioService(VersionedAudioConfiguration(config, 53L))
        val secondService = FakeFlowAudioService(VersionedAudioConfiguration(config, 53L))
        firstService.onListenOpened = { it.ready() }
        secondService.onListenOpened = { it.ready() }
        val admission = Mutex()
        val first = FlowVoiceController(firstService, { true }, {}, UnconfinedTestDispatcher(testScheduler), admission)
        val second = FlowVoiceController(secondService, { true }, {}, UnconfinedTestDispatcher(testScheduler), admission)
        first.listen({}) {}
        runCurrent()
        val firstSession = firstService.sessions.single()
        first.navigationAway()
        second.listen({}) {}
        runCurrent()
        assertTrue(firstSession.navigationRequested)
        assertFalse(firstSession.cancelled)
        assertTrue(secondService.sessions.isEmpty())

        firstSession.finish("old owner turn")
        runCurrent()
        assertEquals(1, secondService.sessions.size)
        first.dispose()
        second.dispose()
    }

    @Test
    fun navigationBeforeRealtimeAdmissionDrainsTheReturnedSession() = runTest {
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(mode = "realtime"))
        val service = FakeFlowAudioService(VersionedAudioConfiguration(config, 54L))
        val admission = CompletableDeferred<RealtimeSpeechSession>()
        service.pendingAdmission = admission
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.listen({}) {}
        runCurrent()
        controller.navigationAway()
        val session = service.sessions.single()
        admission.complete(session)
        runCurrent()
        assertTrue(session.navigationRequested)
        assertFalse(session.cancelled)
        session.finish("completed")
        controller.dispose()
    }

    @Test
    fun realtimeDoesNotListenAgainUntilTheAgentTerminal() = runTest {
        val config = AudioConfigurationV4(conversation = com.lingxi.code.voice.audio.AudioConversationPreference(mode = "realtime"))
        val service = FakeFlowAudioService(VersionedAudioConfiguration(config, 55L))
        service.onListenOpened = { it.ready() }
        val controller = FlowVoiceController(service, { true }, {}, UnconfinedTestDispatcher(testScheduler))
        controller.listen({}) {}
        runCurrent()
        val callbacks = checkNotNull(service.agentCallbacks)
        callbacks.onAgentTurnStarted()
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        callbacks.onPlayback(true)
        callbacks.onPlayback(false)
        assertEquals(OrbPhase.Thinking, controller.state.value.phase)
        callbacks.onAgentTurnCompleted()
        assertEquals(OrbPhase.Listening, controller.state.value.phase)
        callbacks.onTranscript("late user transcript", assistant = false, final = true)
        assertEquals("late user transcript", controller.state.value.userCaption)
        assertEquals(OrbPhase.Listening, controller.state.value.phase)
        callbacks.onPlayback(false)
        assertEquals(OrbPhase.Listening, controller.state.value.phase)
        controller.dispose()
    }

    private class FakeFlowAudioService(var snapshot: VersionedAudioConfiguration) : FlowVoiceAudioService {
        var drain: CompletableDeferred<Unit>? = null
        var providerReady = false
        var speechFailure: com.lingxi.code.voice.audio.DeviceAudioError? = null
        val speechPolicies = mutableListOf<DeviceAudioRoutePolicy>()
        override suspend fun usesSessionSpeech(owner: AudioOwnerKey, snapshot: VersionedAudioConfiguration) = providerReady
        val operations = mutableListOf<DeviceAudioOperation>()
        val owners = mutableListOf<AudioOwnerKey>()
        val listenOperations = mutableListOf<DeviceAudioOperation.Listen>()
        val sessions = mutableListOf<FakeRealtimeListenSession>()
        var pendingAdmission: CompletableDeferred<RealtimeSpeechSession>? = null
        var agentCallbacks: com.lingxi.code.voice.audio.RealtimeAgentCallbacks? = null
        var onListenOpened: (FakeRealtimeListenSession) -> Unit = { session ->
            session.ready()
            session.finish("recognized")
        }

        override suspend fun openRealtimeAgent(owner: AudioOwnerKey, configuration: AudioConfigurationV4,
            callbacks: com.lingxi.code.voice.audio.RealtimeAgentCallbacks): RealtimeSpeechSession {
            agentCallbacks = callbacks
            return openRealtimeListen(
                owner, DeviceAudioOperation.Listen(null, configuration), object : RealtimeSpeechCallbacks {
                    override fun onReady() = callbacks.onReady()
                    override fun onPartial(text: String) = callbacks.onTranscript(text, false, false)
                    override fun onFinal(text: String) = callbacks.onTranscript(text, false, true)
                    override fun onError(code: String, message: String, retriable: Boolean) = callbacks.onError(message)
                    override fun onClosed() = callbacks.onClosed()
                })
        }

        override fun configurationSnapshot() = snapshot

        override suspend fun perform(owner: AudioOwnerKey, operation: DeviceAudioOperation, routePolicy: DeviceAudioRoutePolicy): DeviceAudioResult {
            owners += owner
            operations += operation
            if (operation is DeviceAudioOperation.Speak) speechPolicies += routePolicy
            return when (operation) {
                is DeviceAudioOperation.Speak -> speechFailure?.let { DeviceAudioResult.Failed(it) } ?: DeviceAudioResult.PlaybackCompleted(100L)
                DeviceAudioOperation.EndOwner -> { drain?.await(); DeviceAudioResult.OwnerEnded }
                else -> error("unexpected flow operation: $operation")
            }
        }

        override suspend fun openRealtimeListen(
            owner: AudioOwnerKey,
            operation: DeviceAudioOperation.Listen,
            callbacks: RealtimeSpeechCallbacks,
        ): RealtimeSpeechSession {
            owners += owner
            operations += operation
            listenOperations += operation
            val session = FakeRealtimeListenSession(callbacks).also { created ->
                sessions += created
                onListenOpened(created)
            }
            return pendingAdmission?.await() ?: session
        }
    }

    private class FakeRealtimeListenSession(
        private val callbacks: RealtimeSpeechCallbacks,
    ) : NavigationDrainingRealtimeSession {
        var stopRequested = false
        var cancelled = false
        var navigationRequested = false
        var onStop: () -> Unit = {}

        override fun stop() {
            stopRequested = true
            onStop()
        }

        override fun cancel() {
            cancelled = true
            callbacks.onClosed()
        }

        override fun finishForNavigation() { navigationRequested = true }

        override fun close() = cancel()

        fun ready() = callbacks.onReady()
        fun partial(text: String) = callbacks.onPartial(text)
        fun finish(text: String) {
            callbacks.onFinal(text)
            callbacks.onClosed()
        }
        fun fail(code: String, message: String) {
            callbacks.onError(code, message, retriable = true)
            callbacks.onClosed()
        }
    }
}
