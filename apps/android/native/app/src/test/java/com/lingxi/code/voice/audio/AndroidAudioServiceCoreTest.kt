package com.lingxi.code.voice.audio

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.util.concurrent.ConcurrentHashMap
import com.lingxi.code.voice.resolveSpeechVoiceOverride
import com.lingxi.code.settings.VersionedAudioConfiguration
import com.lingxi.code.bindings.client.AudioOperationResultDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AndroidAudioServiceCoreTest {
    private val epoch = 17L
    private val owner = AudioOwnerKey.session("session-a")

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun callerCancellationAfterPublishedOpenCompletesQueuesUnhandedCloseAndRetainsOwnerFence() = runTest {
        val admission = AudioOwnerMediaOpenAdmission()
        val opened = CompletableDeferred<String>()
        val token = checkNotNull(admission.beginOpen(owner, opened) { true })
        val closeAttempts = AtomicInteger(0)
        val closed = AtomicBoolean(false)
        var failFirstClose = true
        assertTrue(admission.publish(token, listOf(401L)) {
            if (!closed.get()) {
                closeAttempts.incrementAndGet()
                if (failFirstClose) {
                    failFirstClose = false
                    throw IllegalStateException("first close is unconfirmed")
                }
                if (closed.compareAndSet(false, true)) admission.leaseStopped(401L)
            }
        })

        val cleanupRegistry = AndroidMediaOpenCleanupRegistry()
        val waiter = async(start = CoroutineStart.UNDISPATCHED) {
            awaitMediaOpenResult(
                openWork = opened,
                admission = admission,
                token = token,
                onUnhanded = { closeAction ->
                    backgroundScope.launch {
                        runCatching {
                            cleanupRegistry.retainAndRetry(AndroidMediaOpenCleanup { closeAction() })
                        }
                    }
                    Unit
                },
            )
        }
        assertFalse(waiter.isCompleted)

        // Completion becomes available, but cancellation wins before the
        // suspended await continuation can hand the value to its caller.
        opened.complete("published-session")
        waiter.cancel(CancellationException("caller cancelled after publish"))
        runCurrent()
        assertTrue(waiter.isCancelled)
        assertEquals(1, cleanupRegistry.pendingCount())
        assertEquals(1, closeAttempts.get())

        // The owner admission record still owns the close action after the
        // eager retry fails. EndOwner can retry the same resource and receipt.
        val end = admission.beginEnd(owner)
        assertEquals(1, end.closeActions.size)
        end.closeActions.single().invoke()
        assertTrue(closed.get())
        assertTrue(end.drained.isCompleted)
        assertTrue(admission.finishEnd(end, succeeded = true))

        // The cleanup registry's retained retry is idempotent after the owner
        // close receipt and then releases its own handle.
        cleanupRegistry.retryPending()
        assertEquals(0, cleanupRegistry.pendingCount())
        assertEquals(2, closeAttempts.get())
    }

    @Test
    fun failedPartialMediaOpenRetainsLeaseAndRetriesCleanupBeforeOpeningAgain() = runTest {
        val driver = FakeDriver().apply {
            failMediaCaptureStart = true
            failNativeStops = 1
        }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))

        val firstFailure = runCatching {
            service.openMediaAudioPort(owner, capture = true, playback = false)
        }.exceptionOrNull()

        assertTrue(firstFailure is AudioOperationException)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertEquals(1, driver.nativeStopAttempts)

        driver.failMediaCaptureStart = false
        val retried = service.openMediaAudioPort(owner, capture = true, playback = false)

        assertEquals(2, driver.nativeStopAttempts)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        retried.stop()
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun failedPlaybackOpenIsReportedToCallerWithoutAnUnhandledSupervisorFailure() = runTest {
        val driver = FakeDriver().apply { failMediaPlaybackStart = true }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch,
            serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val failure = runCatching { service.openMediaAudioPort(owner, capture = false, playback = true) }.exceptionOrNull()
        assertTrue("unexpected playback open result: $failure", failure is AndroidMediaAudioOpenClosed)
        val cause = (failure as AndroidMediaAudioOpenClosed).original
        assertTrue(cause is AudioOperationException)
        assertEquals(DeviceAudioErrorKind.Unavailable, (cause as AudioOperationException).kind)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun endOwnerDoesNotWaitForItsOwnRegisteredOperation() = runTest {
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), 64, epoch,
            serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))

        val result = withTimeout(5_000) {
            service.execute(request("end-owner-self-join", DeviceAudioOperation.EndOwner))
        }

        assertEquals(DeviceAudioResult.OwnerEnded, result)
    }

    @Test
    fun sameCoroutineCanOpenThenEndOwnerWithoutSelfCancellationOrSelfJoin() = runTest {
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), 64, epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val opened = service.openMediaAudioPort(owner, capture = true, playback = false)
        assertEquals(1, service.diagnostics().activeLeaseCount)

        val ended = withTimeout(5_000) {
            service.execute(request("same-coroutine-end-owner", DeviceAudioOperation.EndOwner))
        }

        assertEquals(DeviceAudioResult.OwnerEnded, ended)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        opened.stop()
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun mediaStopDoesNotConfirmWhenTheExactNativeCloseReceiptFails() = runTest {
        val driver = FakeDriver().apply { failMediaCloseReceipt = true }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch)
        val opened = service.openMediaAudioPort(owner, capture = true, playback = false)
        val failure = runCatching { opened.stop() }.exceptionOrNull()
        assertTrue("a failed native release must remain unconfirmed", failure != null)
        assertEquals(1, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun endOwnerCancelsUnpublishedMediaOpenAndWaitsForStreamExit() = runTest {
        val driver = FakeDriver().apply {
            blockMediaCaptureReady = true
            blockNativeStop = true
        }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val open = async { service.openMediaAudioPort(owner, capture = true, playback = false) }
        driver.mediaCaptureStarted.await()

        val end = async { service.execute(request("end-during-media-open", DeviceAudioOperation.EndOwner)) }
        driver.nativeStopStarted.await()
        assertFalse("EndOwner must wait for native close acknowledgement", end.isCompleted)
        assertEquals(1, driver.mediaCaptureStarts.get())

        val rejectedOpen = runCatching {
            service.openMediaAudioPort(owner, capture = true, playback = false)
        }.exceptionOrNull()
        assertTrue("new admission is fenced while EndOwner drains", rejectedOpen is AudioOperationException)
        assertEquals(1, driver.mediaCaptureStarts.get())

        driver.nativeStopGate.complete(Unit)
        runCurrent()
        assertFalse("native stop alone does not prove the blocking stream has exited", end.isCompleted)
        assertFalse(driver.mediaCaptureExited.isCompleted)

        driver.mediaCaptureReadyGate.complete(Unit)
        assertTrue(runCatching { open.await() }.exceptionOrNull() is kotlinx.coroutines.CancellationException)
        assertEquals(DeviceAudioResult.OwnerEnded, end.await())
        assertTrue(driver.mediaCaptureExited.isCompleted)
        assertEquals(0, service.diagnostics().activeLeaseCount)

        val reopened = service.openMediaAudioPort(owner, capture = true, playback = false)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        reopened.stop()
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun endOwnerKeepsOwnerFencedAfterMediaCloseFailureAndRetriesSessionClose() = runTest {
        val driver = FakeDriver().apply {
            blockMediaCaptureExit = true
            failNativeStops = 1
        }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val open = async { service.openMediaAudioPort(owner, capture = true, playback = false) }
        open.await()
        driver.mediaCaptureStarted.await()
        assertFalse(driver.mediaCaptureExited.isCompleted)

        val firstEnd = service.execute(request("end-media-close-fails", DeviceAudioOperation.EndOwner)) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.NativeFailure, firstEnd.error.kind)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertFalse("failed native close leaves the stream owner unknown", driver.mediaCaptureExited.isCompleted)

        val rejectedOpen = runCatching {
            service.openMediaAudioPort(owner, capture = true, playback = false)
        }.exceptionOrNull()
        assertTrue("an owner with unconfirmed close cannot reopen", rejectedOpen is AudioOperationException)
        val rejectedOperation = service.execute(request("status-while-owner-unknown", DeviceAudioOperation.Status(null))) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.Cancelled, rejectedOperation.error.kind)
        assertEquals(1, driver.mediaCaptureStarts.get())

        driver.blockNativeStop = true
        val retry = async { service.execute(request("retry-media-owner-end", DeviceAudioOperation.EndOwner)) }
        driver.nativeStopStarted.await()
        assertFalse(retry.isCompleted)
        driver.nativeStopGate.complete(Unit)
        runCurrent()
        assertFalse("native stop request is not proof that the stream job released its device", retry.isCompleted)
        assertFalse(driver.mediaCaptureExited.isCompleted)

        driver.mediaCaptureExitGate.complete(Unit)
        assertEquals(DeviceAudioResult.OwnerEnded, retry.await())
        assertTrue(driver.mediaCaptureExited.isCompleted)
        assertEquals(0, service.diagnostics().activeLeaseCount)

        val reopened = service.openMediaAudioPort(owner, capture = true, playback = false)
        reopened.stop()
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun unsupportedProviderFailsBeforeMicrophoneOrLocalFallback() = runTest {
        val driver = FakeDriver()
        val provider = FakeProvider(supported = false)
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, provider)
        val result = service.execute(request("provider-unsupported", DeviceAudioOperation.Listen(null,
            AudioConfigurationV4(recognition = AudioRecognitionPreference(AudioSource.PROVIDER))))) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.Unsupported, result.error.kind)
        assertEquals(0, driver.wavCaptures)
        assertEquals(0, provider.transcriptions)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun selectedAccountQuotaStopsCaptureAndPlaybackBeforeDispatchAndClearsOnSwitch() = runTest {
        val driver = FakeDriver().apply { completePlayback = true }
        val provider = FakeProvider().apply { exhaustedProfile = "account.A" }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, provider)
        fun selected(profile: String): AudioConfigurationV4 {
            val cloud = AudioCloudBinding("explicit_profile", profile, "audio-model")
            return AudioConfigurationV4(recognition = AudioRecognitionPreference(AudioSource.PROVIDER, cloud = cloud),
                speech = AudioSpeechPreference(AudioSource.PROVIDER, cloud = cloud))
        }
        val a = selected("account.A")
        val b = selected("account.B")
        val listen = service.execute(request("blocked-record", DeviceAudioOperation.Listen("en-US", a))) as DeviceAudioResult.Failed
        val speech = service.execute(request("blocked-speak", DeviceAudioOperation.Speak("hello", null, null, null, configuration = a))) as DeviceAudioResult.Failed
        assertEquals(AudioAccountIssue.Quota.message, listen.error.message)
        assertEquals(AudioAccountIssue.Quota.message, speech.error.message)
        assertEquals(0, driver.wavCaptures)
        assertFalse(driver.playStarted.isCompleted)
        assertEquals(0, provider.transcriptions + provider.syntheses)
        assertTrue(service.execute(request("switch-record", DeviceAudioOperation.Listen("en-US", b))) is DeviceAudioResult.Transcript)
        provider.exhaustedProfile = "account.B"
        assertTrue(service.execute(request("switch-speak", DeviceAudioOperation.Speak("hello", null, null, null, configuration = a))) is DeviceAudioResult.PlaybackCompleted)
        assertTrue(service.execute(request("blocked-b", DeviceAudioOperation.Listen("en-US", b))) is DeviceAudioResult.Failed)
        assertEquals(1, driver.wavCaptures)
        assertEquals(1, provider.transcriptions)
        assertEquals(1, provider.syntheses)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun cloudFileRecognitionCapturesWavAndDispatchesAdmittedConfiguration() = runTest {
        val driver = FakeDriver()
        val provider = FakeProvider()
        val configuration = AudioConfigurationV4(recognition = AudioRecognitionPreference(AudioSource.PROVIDER,
            cloud = AudioCloudBinding("explicit_profile", "audio-profile", "audio-model")))
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, provider)
        val result = service.execute(request("provider-listen", DeviceAudioOperation.Listen("en-US", configuration))) as DeviceAudioResult.Transcript
        assertEquals("cloud transcript", result.text)
        assertEquals(1, driver.wavCaptures)
        assertEquals("audio/wav", provider.capture?.mimeType)
        assertEquals(configuration, provider.configuration)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun cloudSynthesisReturnsPcmWithoutPlaybackAndSpeakUsesNativePlayback() = runTest {
        val driver = FakeDriver().apply { completePlayback = true }
        val provider = FakeProvider()
        val configuration = AudioConfigurationV4(speech = AudioSpeechPreference(AudioSource.PROVIDER))
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, provider)
        val rendered = service.execute(request("provider-render", DeviceAudioOperation.Synthesize("hello", null, null, null, configuration))) as DeviceAudioResult.Synthesized
        assertEquals(24_000, rendered.sampleRateHz)
        assertFalse(driver.playStarted.isCompleted)
        val spoken = service.execute(request("provider-speak", DeviceAudioOperation.Speak("hello", null, null, null, configuration = configuration))) as DeviceAudioResult.PlaybackCompleted
        assertEquals(42L, spoken.durationMs)
        assertEquals(2, provider.syntheses)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun hostConfiguredLocalPolicyRejectsProviderSettingsBeforeCloudOrDeviceDispatch() = runTest {
        val driver = FakeDriver()
        val provider = FakeProvider()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, provider)
        val providerConfiguration = AudioConfigurationV4(
            speech = AudioSpeechPreference(AudioSource.PROVIDER),
        )

        val result = service.execute(
            request(
                "local-only-provider-rejected",
                DeviceAudioOperation.Synthesize("hello", null, null, null, providerConfiguration),
                routePolicy = DeviceAudioRoutePolicy.HOST_CONFIGURED_LOCAL_ONLY,
            ),
        ) as DeviceAudioResult.Failed

        assertEquals(DeviceAudioErrorKind.InvalidRequest, result.error.kind)
        assertEquals(0, provider.syntheses)
        assertFalse(driver.playStarted.isCompleted)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun hostConfiguredLocalPolicyRejectsAutomaticProviderVoicePin() = runTest {
        val provider = FakeProvider()
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), 64, epoch, provider)
        val configuration = AudioConfigurationV4(
            speech = AudioSpeechPreference(
                source = AudioSource.AUTOMATIC,
                voice = AudioVoiceSelection(AudioSource.PROVIDER, "provider-voice", "voice-model", "voice-profile"),
            ),
        )

        val result = service.execute(
            request(
                "local-only-provider-voice-rejected",
                DeviceAudioOperation.Synthesize("hello", null, null, null, configuration),
                routePolicy = DeviceAudioRoutePolicy.HOST_CONFIGURED_LOCAL_ONLY,
            ),
        ) as DeviceAudioResult.Failed

        assertEquals(DeviceAudioErrorKind.InvalidRequest, result.error.kind)
        assertEquals(0, provider.syntheses)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun providerCancellationDoesNotReturnLateTranscriptAndReleasesCapture() = runTest {
        val provider = FakeProvider().apply { blockTranscription = true }
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), 64, epoch, provider)
        val pending = request("provider-cancel", DeviceAudioOperation.Listen(null,
            AudioConfigurationV4(recognition = AudioRecognitionPreference(AudioSource.PROVIDER))))
        val result = async { service.execute(pending) }
        provider.transcriptionStarted.await()
        service.cancel(pending.identity)
        assertEquals(DeviceAudioErrorKind.Cancelled, (result.await() as DeviceAudioResult.Failed).error.kind)
        assertTrue(provider.cancelled.contains(pending.identity.id))
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun cancelWaitsForTheMatchingOperationNativeClose() = runTest {
        val driver = FakeDriver().apply { blockNativeStop = true }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val operationIdentity = identity("cancel-play-native-close")
        val playback = async {
            service.execute(request(operationIdentity.id, DeviceAudioOperation.Play(byteArrayOf(1, 0), 16_000)))
        }
        driver.playStarted.await()

        val cancellation = async { service.cancel(operationIdentity) }
        runCurrent()
        driver.nativeStopStarted.await()
        assertFalse("cancel must wait for the operation's native stop", cancellation.isCompleted)
        assertEquals(1, service.diagnostics().activeLeaseCount)

        driver.nativeStopGate.complete(Unit)
        cancellation.await()
        assertTrue(playback.await() is DeviceAudioResult.Failed)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun failedOneShotCancellationRetainsItsLeaseUntilRetryConfirmsStop() = runTest {
        val driver = FakeDriver().apply { failNativeStops = 2 }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val operationIdentity = identity("cancel-play-stop-fails")
        val playback = async {
            service.execute(request(operationIdentity.id, DeviceAudioOperation.Play(byteArrayOf(1, 0), 16_000)))
        }
        driver.playStarted.await()

        val failed = runCatching { service.cancel(operationIdentity) }.exceptionOrNull()
        assertTrue(failed is AudioOperationException)
        assertEquals(DeviceAudioErrorKind.NativeFailure, (failed as AudioOperationException).kind)
        assertTrue(playback.await() is DeviceAudioResult.Failed)
        assertEquals(1, service.diagnostics().activeLeaseCount)

        driver.failNativeStops = 0
        service.cancel(operationIdentity)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(3, driver.nativeStopAttempts)
    }

    @Test
    fun failedRecordingCancellationKeepsTheHandleAndFailsClosedForRetry() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val operationIdentity = identity("cancel-recording-stop-fails")
        val started = service.execute(
            request(operationIdentity.id, DeviceAudioOperation.StartRecording(16_000, "audio/m4a")),
        ) as DeviceAudioResult.RecordingStarted
        driver.failNativeStops = 1

        val failed = runCatching { service.cancel(operationIdentity) }.exceptionOrNull()
        assertTrue(failed is AudioOperationException)
        assertEquals(DeviceAudioErrorKind.NativeFailure, (failed as AudioOperationException).kind)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertEquals(
            DeviceAudioResult.Status(recording = true, playing = false),
            service.execute(request("cancel-recording-still-active", DeviceAudioOperation.Status(started.handle))),
        )

        service.cancel(operationIdentity)
        assertEquals(2, driver.nativeStopAttempts)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(
            DeviceAudioResult.Status(recording = false, playing = false),
            service.execute(request("cancel-recording-released", DeviceAudioOperation.Status(started.handle))),
        )
    }

    @Test
    fun cancelStopsTheOffloadSessionOwnedByTheOperationIdentity() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val operationIdentity = identity("cancel-offload-session")
        assertTrue(
            service.execute(
                request(operationIdentity.id, DeviceAudioOperation.OffloadMediaPlay("music", "/music/a.mp3")),
            ) is DeviceAudioResult.OffloadMedia,
        )
        assertEquals(1, service.diagnostics().activeLeaseCount)

        service.cancel(identity("unrelated-offload-cancel"))
        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertEquals(
            DeviceAudioResult.Status(recording = false, playing = true),
            service.execute(request("cancel-offload-still-playing", DeviceAudioOperation.Status(null))),
        )

        service.cancel(operationIdentity)

        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(1, driver.nativeStopAttempts)
        assertEquals(
            DeviceAudioResult.Status(recording = false, playing = false),
            service.execute(request("cancel-offload-status", DeviceAudioOperation.Status(null))),
        )
    }

    @Test
    fun cancellationTombstonesDoNotMatchSameStringIdWithNewGenerationOrEpoch() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val stale = AudioOperationIdentity("reused-logical-id", generation = 41L, serviceEpoch = epoch)
        fun offloadRequest(identity: AudioOperationIdentity) = DeviceAudioRequest(
            identity = identity,
            owner = owner,
            timeoutBudgetMs = null,
            maxPayloadBytes = 64,
            operation = DeviceAudioOperation.OffloadMediaPlay("music", "/music/a.mp3"),
        )

        service.cancel(stale)
        val nextGeneration = stale.copy(generation = stale.generation + 1L)
        assertTrue(service.execute(offloadRequest(nextGeneration)) is DeviceAudioResult.OffloadMedia)
        service.cancel(stale)
        assertEquals("old-generation cancel must not stop the new lease", 1, service.diagnostics().activeLeaseCount)
        assertEquals(0, driver.nativeStopAttempts)
        service.cancel(nextGeneration)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(1, driver.nativeStopAttempts)

        assertEquals(epoch + 1L, service.invalidate())
        val nextEpoch = stale.copy(serviceEpoch = epoch + 1L)
        assertTrue(service.execute(offloadRequest(nextEpoch)) is DeviceAudioResult.OffloadMedia)
        service.cancel(stale)
        assertEquals("old-epoch cancel must not stop the new lease", 1, service.diagnostics().activeLeaseCount)
        assertEquals(1, driver.nativeStopAttempts)
        service.cancel(nextEpoch)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(2, driver.nativeStopAttempts)
    }

    @Test
    fun nativeCaptureHonorsWavFormatAndPlaybackUsesSuppliedPcm() = runTest {
        val driver = FakeDriver().apply { completePlayback = true }
        val core = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch)
        val capture = core.execute(request("bounded-capture", DeviceAudioOperation.Capture(16_000, "wav"))) as DeviceAudioResult.Recording
        assertEquals("audio/wav", capture.mimeType)
        val played = core.execute(request("bounded-play", DeviceAudioOperation.Play(byteArrayOf(1, 0), 16_000))) as DeviceAudioResult.PlaybackCompleted
        assertEquals(42L, played.durationMs)
        val invalid = core.execute(request("capture-format", DeviceAudioOperation.Capture(16_000, "mp3"))) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.Unsupported, invalid.error.kind)
        assertEquals(1, driver.wavCaptures)
    }

    @Test
    fun providerTranscribesSuppliedRecordingWithoutMicrophonePermissionOrCapture() = runTest {
        val configuration = AudioConfigurationV4(recognition = AudioRecognitionPreference(AudioSource.PROVIDER))
        val provider = FakeProvider()
        val driver = FakeDriver()
        val core = AndroidAudioServiceCore(FakeRuntime(savedConfiguration = configuration, micGranted = false), driver, 64, epoch, provider)
        val recording = DeviceAudioCapture(byteArrayOf(1, 2, 3), "audio/m4a")
        val transcript = core.execute(request("encoded-cloud", DeviceAudioOperation.Transcribe(recording, "en-US"))) as DeviceAudioResult.Transcript
        assertEquals("cloud transcript", transcript.text)
        assertEquals(recording, provider.capture)
        assertEquals(0, driver.wavCaptures)
    }

    @Test
    fun automaticUsesTheSessionForRecognitionAndSpeechWithoutReusingAnInactiveBinding() = runTest {
        val provider = FakeProvider()
        val inactive = AudioCloudBinding("explicit_profile", "old-profile", "old-model", "old-workspace")
        val configuration = AudioConfigurationV4(
            recognition = AudioRecognitionPreference(cloud = inactive),
            speech = AudioSpeechPreference(cloud = inactive),
        )
        val service = AndroidAudioServiceCore(FakeRuntime(savedConfiguration = configuration), FakeDriver().apply { completePlayback = true }, 64, epoch, provider)
        val result = service.execute(request("auto-listen", DeviceAudioOperation.Listen(null))) as DeviceAudioResult.Transcript
        assertEquals("cloud transcript", result.text)
        val recording = DeviceAudioCapture(byteArrayOf(1, 2), "audio/wav")
        assertTrue(service.execute(request("auto-file", DeviceAudioOperation.Transcribe(recording, null))) is DeviceAudioResult.Transcript)
        assertTrue(service.execute(request("auto-tts", DeviceAudioOperation.Synthesize("hello", null, null, null))) is DeviceAudioResult.Synthesized)
        assertTrue(service.execute(request("auto-play", DeviceAudioOperation.Speak("hello", null, null, null))) is DeviceAudioResult.PlaybackCompleted)
        assertEquals(2, provider.transcriptions)
        assertEquals(2, provider.syntheses)
        assertEquals(List(4) { AudioCloudBinding() }, provider.probes)
        assertEquals(inactive, configuration.speech.cloud)
    }

    @Test
    fun automaticFallsBackBeforeCaptureButHonorsLocalPinsAndHostPolicy() = runTest {
        val provider = FakeProvider(supported = false)
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), 64, epoch, provider)
        val local = service.execute(request("auto-no-asr", DeviceAudioOperation.Listen(null))) as DeviceAudioResult.Transcript
        assertEquals("offline transcript", local.text)
        assertTrue(service.execute(request("auto-no-tts", DeviceAudioOperation.Synthesize("hi", null, null, null))) is DeviceAudioResult.Synthesized)
        assertEquals(2, provider.probes.size)
        val explicit = AudioConfigurationV4(recognition = AudioRecognitionPreference(AudioSource.SYSTEM))
        assertTrue(service.execute(request("system-only", DeviceAudioOperation.Listen(null, explicit))) is DeviceAudioResult.Transcript)
        assertTrue(service.execute(request("pinned-voice", DeviceAudioOperation.Synthesize("hi", null, null, "system:local"))) is DeviceAudioResult.Synthesized)
        assertTrue(service.execute(request("local-only", DeviceAudioOperation.Listen(null)).copy(
            routePolicy = DeviceAudioRoutePolicy.HOST_CONFIGURED_LOCAL_ONLY,
        )) is DeviceAudioResult.Transcript)
        assertEquals(2, provider.probes.size)
        assertEquals(0, provider.transcriptions + provider.syntheses)
    }

    @Test fun onlyCurrentSelectionCanPublishProviderReadinessAcrossOperationsAndEpochs() = runTest {
        for (blocked in listOf(false, true)) {
            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            fun capability(id: String, exhausted: Boolean) = ProviderAudioCapability(
                true, "ready", null, "account.$id", "test", "model", listOf("model"),
                accountIssue = if (exhausted) AudioAccountIssue.Quota else null, sessionId = id, sessionAccountScope = id,
            )
            val provider = object : ProviderAudioBridge by FakeProvider() {
                override suspend fun capabilities(
                    request: DeviceAudioRequest, configuration: AudioConfigurationV4, kind: String,
                ): ProviderAudioCapability {
                    entered.complete(Unit)
                    release.await()
                    return capability("A", !blocked)
                }
            }
            val config = AudioConfigurationV4(recognition = AudioRecognitionPreference(AudioSource.PROVIDER))
            val service = AndroidAudioServiceCore(FakeRuntime(savedConfiguration = config), FakeDriver(), 64, epoch, provider,
                serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
            val old = AndroidAudioServiceCore.ProviderPreview(epoch, service.configurationSnapshot())
            service.beginProviderPreview(old)
            val operation = async {
                service.execute(request("old-probe", DeviceAudioOperation.Transcribe(
                    DeviceAudioCapture(byteArrayOf(1, 2), "audio/m4a"), null)))
            }
            entered.await()
            val current = AndroidAudioServiceCore.ProviderPreview(epoch, service.configurationSnapshot())
            service.beginProviderPreview(current)
            service.publishProviderPreview(current, capability("B", blocked), null)
            val before = service.capabilities()
            val expected = if (blocked) DeviceAudioReadiness.UNAVAILABLE else DeviceAudioReadiness.READY
            assertEquals(expected, before.readiness[DeviceAudioOperationKind.LISTEN])
            service.publishProviderPreview(old, capability("A", !blocked), null)
            service.endProviderPreview(old)
            release.complete(Unit)
            operation.await()
            assertEquals(before.supportRevision, service.capabilities().supportRevision)
            assertEquals(expected, service.capabilities().readiness[DeviceAudioOperationKind.TRANSCRIBE])
            val stale = AndroidAudioServiceCore.ProviderPreview(epoch, VersionedAudioConfiguration(config, 99))
            service.beginProviderPreview(stale)
            service.publishProviderPreview(stale, capability("old-config", false), null)
            assertEquals(DeviceAudioReadiness.UNAVAILABLE, service.capabilities().readiness[DeviceAudioOperationKind.LISTEN])
            service.beginProviderPreview(current)
            service.publishProviderPreview(current, capability("B", false), null)
            service.invalidate()
            assertEquals(epoch + 1, service.providerPreviewEpoch.value)
            service.beginProviderPreview(current)
            service.publishProviderPreview(current, capability("late", false), null)
            assertEquals(DeviceAudioReadiness.UNAVAILABLE, service.capabilities().readiness[DeviceAudioOperationKind.LISTEN])
            val refreshed = AndroidAudioServiceCore.ProviderPreview(epoch + 1, service.configurationSnapshot())
            service.beginProviderPreview(refreshed)
            service.publishProviderPreview(refreshed, capability("fresh", false), null)
            assertEquals(DeviceAudioReadiness.READY, service.capabilities().readiness[DeviceAudioOperationKind.LISTEN])
            service.endProviderPreview(refreshed)
            assertEquals(DeviceAudioReadiness.UNAVAILABLE, service.capabilities().readiness[DeviceAudioOperationKind.LISTEN])
        }
    }

    private class FakeProvider(private val supported: Boolean = true) : ProviderAudioBridge {
        var transcriptions = 0
        var syntheses = 0
        var capture: DeviceAudioCapture? = null
        var configuration: AudioConfigurationV4? = null
        var blockTranscription = false
        var exhaustedProfile: String? = null
        val transcriptionStarted = CompletableDeferred<Unit>()
        val cancelled = mutableListOf<String>()
        val probes = mutableListOf<AudioCloudBinding>()
        override suspend fun capabilities(request: DeviceAudioRequest, configuration: AudioConfigurationV4, kind: String): ProviderAudioCapability {
            probes += if (kind == "recognition") configuration.recognition.cloud else configuration.speech.cloud
            return ProviderAudioCapability(supported, if (supported) "ready" else "unsupported", "test capability",
                probes.last().profileId ?: "audio-profile", "openai", "audio-model", listOf("audio-model"),
                accountIssue = if (exhaustedProfile != null && probes.last().profileId == exhaustedProfile) AudioAccountIssue.Quota else null)
        }
        override suspend fun transcribe(request: DeviceAudioRequest, configuration: AudioConfigurationV4, capture: DeviceAudioCapture): SttResult {
            transcriptions++; this.capture = capture; this.configuration = configuration
            transcriptionStarted.complete(Unit)
            if (blockTranscription) awaitCancellation()
            return SttResult.Ok("cloud transcript", "en-US", null)
        }
        override suspend fun synthesize(request: DeviceAudioRequest, configuration: AudioConfigurationV4, text: String): Pair<ByteArray, Int> {
            syntheses++; return byteArrayOf(1, 0, 2, 0) to 24_000
        }
        override suspend fun cancel(operationId: String) { cancelled += operationId }
    }

    @Test
    fun recordingLimitReleasesCaptureAndStatusAllowsRestart() = runTest {
        val driver = FakeDriver().apply { blockNativeStop = true }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val started = service.execute(request("limit-start", DeviceAudioOperation.StartRecording(16_000, "audio/m4a"))) as DeviceAudioResult.RecordingStarted
        val oldTermination = driver.recordingTermination!!
        oldTermination(DeviceAudioError(DeviceAudioErrorKind.MediaTooLarge, "limit reached"))
        // Native cleanup starts without a Status/Stop request.
        driver.nativeStopStarted.await()
        driver.nativeStopGate.complete(Unit)
        // Status also waits for native resource release, independent of callback scheduling.
        val status = service.execute(request("limit-status", DeviceAudioOperation.Status(started.handle))) as DeviceAudioResult.Status
        assertFalse(status.recording)
        val next = service.execute(request("after-limit", DeviceAudioOperation.StartRecording(16_000, "audio/m4a"))) as DeviceAudioResult.RecordingStarted
        oldTermination(DeviceAudioError(DeviceAudioErrorKind.MediaTooLarge, "late duplicate"))
        assertTrue((service.execute(request("new-status", DeviceAudioOperation.Status(next.handle))) as DeviceAudioResult.Status).recording)
        service.execute(request("new-stop", DeviceAudioOperation.StopRecording(next.handle)))
    }

    @Test
    fun recordingLimitPreservesFailureForStop() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val started = service.execute(request("failure-start", DeviceAudioOperation.StartRecording(16_000, "audio/m4a"))) as DeviceAudioResult.RecordingStarted
        driver.recordingTermination!!(DeviceAudioError(DeviceAudioErrorKind.MediaTooLarge, "limit reached"))
        val stopped = service.execute(request("failure-stop", DeviceAudioOperation.StopRecording(started.handle))) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.MediaTooLarge, stopped.error.kind)
        assertFalse((service.execute(request("failure-status", DeviceAudioOperation.Status(null))) as DeviceAudioResult.Status).recording)
    }

    @Test
    fun identityHistoryIsBoundedWhileRecentRequestsRemainProtected() = runTest {
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch)
        repeat(4_097) { index ->
            assertTrue(service.execute(request("history-$index", DeviceAudioOperation.Status(null))) is DeviceAudioResult.Status)
        }
        val recent = service.execute(request("history-4096", DeviceAudioOperation.Status(null))) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.InvalidRequest, recent.error.kind)
        assertTrue(service.execute(request("history-0", DeviceAudioOperation.Status(null))) is DeviceAudioResult.Status)
    }

    @Test
    fun replayedEndOwnerCannotStopANewRecording() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val end = request("end-once", DeviceAudioOperation.EndOwner)
        assertEquals(DeviceAudioResult.OwnerEnded, service.execute(end))
        val started = service.execute(request("new-recording", DeviceAudioOperation.StartRecording(16_000, "audio/m4a"))) as DeviceAudioResult.RecordingStarted

        val replay = service.execute(end) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.InvalidRequest, replay.error.kind)
        assertEquals(0, driver.recordingStops)
        service.execute(request("stop-new-recording", DeviceAudioOperation.StopRecording(started.handle)))
    }

    @Test
    fun completedIdentityCannotBeReusedForRealtimeListening() = runTest {
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch)
        service.execute(request("used", DeviceAudioOperation.Status(null)))
        val callbacks = object : RealtimeSpeechCallbacks {
            override fun onPartial(text: String) = Unit
            override fun onFinal(text: String) = Unit
            override fun onError(code: String, message: String, retriable: Boolean) = Unit
        }
        var rejected = false
        try {
            service.openRealtimeListen(request("used", DeviceAudioOperation.Listen(null)), callbacks)
        } catch (_: kotlinx.coroutines.CancellationException) {
            rejected = true
        }
        assertTrue("realtime admission shares completed identity protection", rejected)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun busySpeakReturnsImmediatelyWhileAnotherPlaybackIsActive() = runTest {
        val trace = mutableListOf<String>()
        val runtime = FakeRuntime(trace)
        val driver = FakeDriver(trace)
        val service = AndroidAudioServiceCore(runtime, driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val first = launch { service.execute(request("speak-one", DeviceAudioOperation.Speak("hello", null, null, null))) }
        runCurrent()
        driver.playStarted.await()

        val second = service.execute(request("speak-two", DeviceAudioOperation.Speak("again", null, null, null)))
        assertEquals(DeviceAudioErrorKind.Busy, (second as DeviceAudioResult.Failed).error.kind)
        assertFalse(first.isCompleted)

        val invalidation = launch { service.invalidate() }
        runCurrent()
        invalidation.join()
        first.join()
        assertTrue(trace.contains("native-stop"))
        assertTrue(trace.contains("play-settled"))
        assertFalse("interrupted audio must not report natural playback completion", trace.contains("play-natural"))
    }

    @Test
    fun invalidationWaitsForCancelledSpeechRuntimeCleanupBeforeReturning() = runTest {
        val trace = mutableListOf<String>()
        val runtime = FakeRuntime(trace).apply { blockRender = true }
        val driver = FakeDriver(trace)
        val service = AndroidAudioServiceCore(runtime, driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val speak = launch { service.execute(request("speak-blocked", DeviceAudioOperation.Speak("hello", null, null, null))) }
        runCurrent()
        runtime.renderStarted.await()

        val invalidation = launch {
            service.invalidate()
            trace += "invalidated"
        }
        runCurrent()
        runtime.renderCleanupStarted.await()
        val newAdmission = launch {
            service.execute(request("after-invalidate", DeviceAudioOperation.Status(null)))
        }
        runCurrent()
        assertFalse("invalidation waits for runtime cleanup", invalidation.isCompleted)
        assertFalse("new operations cannot cross the invalidation boundary", newAdmission.isCompleted)
        runtime.renderCleanupGate.complete(Unit)
        invalidation.join()
        newAdmission.join()
        speak.join()

        assertTrue(runtime.renderCleaned.isCompleted)
        assertTrue(trace.indexOf("render-cleanup") < trace.indexOf("invalidated"))
    }

    @Test
    fun targetedCancellationWaitsForRuntimeCleanupBeforeSettling() = runTest {
        val trace = mutableListOf<String>()
        val runtime = FakeRuntime(trace).apply { blockRender = true }
        val service = AndroidAudioServiceCore(runtime, FakeDriver(trace), maxPayloadBytes = 64, initialEpoch = epoch)
        val operationIdentity = identity("cancel-and-cleanup")
        val request = DeviceAudioRequest(
            identity = operationIdentity,
            owner = owner,
            timeoutBudgetMs = null,
            maxPayloadBytes = 64,
            operation = DeviceAudioOperation.Synthesize("hello", null, null, null),
        )
        val synthesis = launch { service.execute(request) }
        runCurrent()
        runtime.renderStarted.await()

        val cancellation = launch { service.cancel(operationIdentity) }
        runCurrent()
        runtime.renderCleanupStarted.await()
        assertFalse("cancel must join native renderer cleanup", cancellation.isCompleted)
        assertEquals(1, service.diagnostics().activeLeaseCount)

        runtime.renderCleanupGate.complete(Unit)
        cancellation.join()
        synthesis.join()

        assertTrue(runtime.renderCleaned.isCompleted)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(0, service.diagnostics().pendingOperationCount)
    }

    @Test
    fun recordingHandleSurvivesCompletedStartAndStopUsesStableOwnerWithNewOperationIdentity() = runTest {
        val runtime = FakeRuntime()
        val driver = FakeDriver()
        driver.recordingBytes = byteArrayOf(1, 2, 3)
        val service = AndroidAudioServiceCore(runtime, driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val started = service.execute(request("start", DeviceAudioOperation.StartRecording(16_000, "audio/m4a"))) as DeviceAudioResult.RecordingStarted

        assertTrue((service.execute(request("status", DeviceAudioOperation.Status(null))) as DeviceAudioResult.Status).recording)
        assertEquals("a completed start must not retain its operation state", 0, retainedLeaseEntries(service, "leaseOperations"))
        val result = service.execute(
            request("different-stop-id", DeviceAudioOperation.StopRecording(started.handle)),
        ) as DeviceAudioResult.Recording
        assertEquals("audio/m4a", result.mimeType)
        assertEquals(listOf<Byte>(1, 2, 3), result.bytes.toList())
        assertFalse((service.execute(request("status-after-stop", DeviceAudioOperation.Status(null))) as DeviceAudioResult.Status).recording)
    }

    @Test
    fun wrongOwnerCannotStopOrObserveRecording() = runTest {
        val runtime = FakeRuntime()
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(runtime, driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val started = service.execute(request("start", DeviceAudioOperation.StartRecording(16_000, "audio/m4a"))) as DeviceAudioResult.RecordingStarted
        val otherOwner = request("wrong-owner", DeviceAudioOperation.StopRecording(started.handle), owner = AudioOwnerKey.session("session-b"))

        val result = service.execute(otherOwner) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.NotRecording, result.error.kind)
        assertEquals(0, driver.recordingStops)
    }

    @Test
    fun endedSessionOwnerCanStartANewOperationAfterEndOwnerBoundary() = runTest {
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        assertEquals(DeviceAudioResult.OwnerEnded, service.execute(request("end", DeviceAudioOperation.EndOwner)))

        val status = service.execute(request("reopened", DeviceAudioOperation.Status(null)))
        assertEquals(DeviceAudioResult.Status(recording = false, playing = false), status)
    }

    @Test
    fun endOwnerWaitsUntilActivePlaybackHasStopped() = runTest {
        val trace = mutableListOf<String>()
        val driver = FakeDriver(trace).apply { blockNativeStop = true }
        val service = AndroidAudioServiceCore(FakeRuntime(trace), driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val speak = launch {
            service.execute(request("speak-before-stop", DeviceAudioOperation.Speak("hello", null, null, null)))
        }
        runCurrent()
        driver.playStarted.await()

        val stopAudio = async {
            service.execute(request("stop-audio", DeviceAudioOperation.EndOwner))
        }
        runCurrent()
        driver.nativeStopStarted.await()
        assertFalse("EndOwner must wait for the native stop to settle", stopAudio.isCompleted)

        driver.nativeStopGate.complete(Unit)
        assertEquals(DeviceAudioResult.OwnerEnded, stopAudio.await())
        speak.join()

        assertTrue(trace.contains("play-settled"))
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(0, retainedLeaseEntries(service, "leaseOperations"))
        assertEquals(0, retainedLeaseEntries(service, "nativeStopCompletion"))
    }

    @Test
    fun failedNativeStopCanBeRetriedByEndOwner() = runTest {
        val driver = FakeDriver().apply { failNativeStops = 1 }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        service.execute(request("start-for-retry", DeviceAudioOperation.StartRecording(16_000, "audio/m4a")))

        val failed = service.execute(request("end-fails-once", DeviceAudioOperation.EndOwner)) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.NativeFailure, failed.error.kind)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertEquals(0, retainedLeaseEntries(service, "nativeStopCompletion"))

        assertEquals(DeviceAudioResult.OwnerEnded, service.execute(request("end-retries", DeviceAudioOperation.EndOwner)))
        assertEquals(2, driver.nativeStopAttempts)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(0, retainedLeaseEntries(service, "leaseOperations"))
        assertEquals(0, retainedLeaseEntries(service, "nativeStopCompletion"))
    }

    @Test
    fun failedRecordingReleaseKeepsTheHandleAvailableForRetry() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val started = service.execute(request("record-before-stop-failure", DeviceAudioOperation.StartRecording(16_000, "audio/m4a")))
            as DeviceAudioResult.RecordingStarted
        driver.failNativeStops = 1

        val failed = service.execute(request("record-stop-fails", DeviceAudioOperation.StopRecording(started.handle)))
            as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.NativeFailure, failed.error.kind)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertEquals(
            DeviceAudioResult.Status(recording = true, playing = false),
            service.execute(request("record-status-after-stop-failure", DeviceAudioOperation.Status(started.handle))),
        )

        assertTrue(service.execute(request("record-stop-retries", DeviceAudioOperation.StopRecording(started.handle))) is DeviceAudioResult.Recording)
        assertEquals(1, driver.recordingStops)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        val duplicate = service.execute(request("record-stop-duplicate", DeviceAudioOperation.StopRecording(started.handle))) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.NotRecording, duplicate.error.kind)
    }

    @Test
    fun failedMediaReleaseKeepsTheSessionAvailableForRetry() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        assertTrue(service.execute(request("media-before-stop-failure", DeviceAudioOperation.OffloadMediaPlay("music", "/music/a.mp3"))) is DeviceAudioResult.OffloadMedia)
        driver.failNativeStops = 1

        val failed = service.execute(request("media-stop-fails", DeviceAudioOperation.OffloadMediaControl("music", OffloadMediaCommand.STOP)))
            as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.NativeFailure, failed.error.kind)
        assertEquals(1, service.diagnostics().activeLeaseCount)

        assertTrue(service.execute(request("media-stop-retries", DeviceAudioOperation.OffloadMediaControl("music", OffloadMediaCommand.STOP))) is DeviceAudioResult.OffloadMedia)
        assertEquals(2, driver.nativeStopAttempts)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun failedInvalidationKeepsAdmissionFencedAndCanRetryNativeStop() = runTest {
        val driver = FakeDriver().apply { failNativeStops = 1 }
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        service.execute(request("start-before-failed-invalidate", DeviceAudioOperation.StartRecording(16_000, "audio/m4a")))

        val error = runCatching { service.invalidate() }.exceptionOrNull()
        assertTrue(error is AudioOperationException)
        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertEquals(0, retainedLeaseEntries(service, "nativeStopCompletion"))
        val blocked = service.execute(request("status-after-failed-invalidate", DeviceAudioOperation.Status(null)))
            as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.Cancelled, blocked.error.kind)

        assertEquals(epoch + 1L, service.invalidate())
        assertEquals(2, driver.nativeStopAttempts)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(0, retainedLeaseEntries(service, "leaseOperations"))
        assertEquals(0, retainedLeaseEntries(service, "nativeStopCompletion"))
    }

    @Test
    fun latePermissionGrantCannotStartCaptureAfterOperationCancellation() = runTest {
        val runtime = FakeRuntime()
        val driver = FakeDriver().apply { waitForPermissionGrant = true }
        val service = AndroidAudioServiceCore(runtime, driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val identity = identity("late-start")
        val starting = launch { service.execute(request(identity.id, DeviceAudioOperation.StartRecording(16_000, "audio/m4a"))) }
        runCurrent()
        driver.permissionWaitStarted.await()

        val cancel = launch { service.cancel(identity) }
        runCurrent()
        cancel.join()
        assertTrue(cancel.isCompleted)
        driver.deliverLatePermissionGrant()
        starting.join()

        assertFalse(driver.captureStarted)
        assertTrue(driver.events.contains("late-start-rejected"))
    }

    @Test
    fun cancellationBeforeExecuteRegistrationRejectsOnlyThatIdentity() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        val cancelledIdentity = AudioOperationIdentity("cancelled-before-register", generation = 71L, serviceEpoch = epoch)

        service.cancel(cancelledIdentity)
        val rejected = service.execute(
            DeviceAudioRequest(
                identity = cancelledIdentity,
                owner = owner,
                timeoutBudgetMs = null,
                maxPayloadBytes = 64,
                operation = DeviceAudioOperation.StartRecording(16_000, "audio/m4a"),
            ),
        ) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.Cancelled, rejected.error.kind)
        assertFalse(driver.captureStarted)

        val freshIdentity = AudioOperationIdentity("fresh-after-cancel", generation = 0L, serviceEpoch = epoch)
        val started = service.execute(
            DeviceAudioRequest(
                identity = freshIdentity,
                owner = owner,
                timeoutBudgetMs = null,
                maxPayloadBytes = 64,
                operation = DeviceAudioOperation.StartRecording(16_000, "audio/m4a"),
            ),
        ) as DeviceAudioResult.RecordingStarted
        assertTrue(driver.captureStarted)
        service.execute(request("stop-fresh", DeviceAudioOperation.StopRecording(started.handle)))
    }

    @Test
    fun earlyReleaseDuringProviderRecorderStartupNeverUploadsALateRecording() = runTest {
        val ready = CompletableDeferred<Unit>()
        val driver = FakeDriver().apply { wavReadyGate = ready }
        val provider = FakeProvider()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, 64, epoch, provider)
        val closed = CompletableDeferred<Unit>()
        var started = false
        val session = service.openRealtimeListen(
            request("early-release", DeviceAudioOperation.Listen(null)), object : RealtimeSpeechCallbacks {
                override fun onReady() { started = true }
                override fun onPartial(text: String) {}
                override fun onFinal(text: String) {}
                override fun onError(code: String, message: String, retriable: Boolean) {}
                override fun onClosed() { closed.complete(Unit) }
            },
        )
        withContext(Dispatchers.Default) { withTimeout(5_000) { driver.wavStarting.await() } }
        session.stop()
        ready.complete(Unit)
        withContext(Dispatchers.Default) { withTimeout(5_000) { closed.await() } }
        assertFalse(started)
        assertEquals(0, provider.transcriptions)
        assertTrue(driver.stoppedOnReady)
    }

    @Test
    fun realtimeListenReleaseStopsItsRegisteredSessionAndSettlesCaptureLease() = runTest {
        val trace = mutableListOf<String>()
        val runtime = FakeRuntime(trace)
        val service = AndroidAudioServiceCore(runtime, FakeDriver(trace), maxPayloadBytes = 64, initialEpoch = epoch)
        var partial: String? = null
        var transcript: String? = null
        var terminalError: String? = null
        val callbacks = object : RealtimeSpeechCallbacks {
            override fun onPartial(text: String) { partial = text }
            override fun onFinal(text: String) { transcript = text }
            override fun onError(code: String, message: String, retriable: Boolean) { terminalError = code }
        }

        val session = service.openRealtimeListen(
            request("live-listen", DeviceAudioOperation.Listen(null)),
            callbacks,
        )
        assertEquals("partial", partial)
        assertEquals(DeviceAudioReadiness.BUSY, service.capabilities().readiness[DeviceAudioOperationKind.LISTEN])

        session.stop()
        withContext(Dispatchers.IO) {
            val deadline = System.nanoTime() + 2_000_000_000L
            while (service.diagnostics().activeLeaseCount != 0 && System.nanoTime() < deadline) {
                Thread.sleep(1)
            }
        }

        assertEquals("recognized after release", transcript)
        assertEquals("a delivered final transcript must not be followed by a false no-speech error", null, terminalError)
        assertTrue("recognizer teardown must precede driver release: $trace", trace.indexOf("recognizer-stop") < trace.indexOf("native-stop"))
        assertEquals(DeviceAudioReadiness.READY, service.capabilities().readiness[DeviceAudioOperationKind.LISTEN])
    }

    @Test
    fun recognizerBusyIsReportedAsAudioUnavailable() = runTest {
        val runtime = FakeRuntime(systemListenErrorCode = "audio_io_unavailable")
        val service = AndroidAudioServiceCore(runtime, FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch)

        val result = service.execute(request("recognizer-busy", DeviceAudioOperation.Listen(null)))

        assertEquals(
            DeviceAudioResult.Failed(DeviceAudioError(DeviceAudioErrorKind.Unavailable, "recognizer unavailable")),
            result,
        )
    }

    @Test
    fun defaultVoiceOverridesPermitAutomaticFallbackEvenWithASavedVoice() = runTest {
        for (saved in listOf(null, AudioVoiceSelection(AudioSource.SYSTEM, "saved-voice"))) {
            for (override in listOf("default", "auto", " DEFAULT ", "Auto")) {
                val runtime = FakeRuntime(failSystemRender = true, savedVoice = saved)
                val service = AndroidAudioServiceCore(runtime, FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch)
                val result = service.execute(request("fallback-$override", DeviceAudioOperation.Synthesize(text = "hello", language = null, rate = null, voice = override)))
                assertTrue("override $override must clear saved voice $saved", result is DeviceAudioResult.Synthesized)
                assertEquals("offline", service.diagnostics().recentOperations.last().effectiveSource)
                assertEquals(0, service.diagnostics().activeLeaseCount)
            }
        }
    }

    @Test
    fun explicitVoiceStillPreventsAutomaticFallback() = runTest {
        val service = AndroidAudioServiceCore(FakeRuntime(failSystemRender = true), FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch)
        val result = service.execute(request("fixed-voice", DeviceAudioOperation.Synthesize(text = "hello", language = null, rate = null, voice = "system:chosen"))) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.Unavailable, result.error.kind)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun diagnosticsRecordPinnedRevisionAndEffectiveAutomaticFallbackWithoutPayloads() = runTest {
        val runtime = FakeRuntime(snapshotRevision = 23L, failSystemRender = true)
        val service = AndroidAudioServiceCore(runtime, FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch)

        val result = service.execute(request("fallback-synthesis", DeviceAudioOperation.Synthesize("private text", null, null, null)))

        assertTrue(result is DeviceAudioResult.Synthesized)
        val diagnostics = service.diagnostics()
        assertEquals(0, diagnostics.activeLeaseCount)
        assertEquals(0, diagnostics.pendingOperationCount)
        val settled = diagnostics.recentOperations.last()
        assertEquals("synthesize", settled.operationKind)
        assertEquals("settled", settled.phase)
        assertEquals(23L, settled.configurationRevision)
        assertEquals("automatic", settled.requestedSource)
        assertEquals("offline", settled.effectiveSource)
        assertEquals("systemUnavailable", settled.fallbackReason)
    }

    @Test
    fun automaticRecognitionFallsBackOnlyForSystemUnavailableBeforeCapture() = runTest {
        val runtime = FakeRuntime(snapshotRevision = 29L, failSystemListen = true)
        val service = AndroidAudioServiceCore(runtime, FakeDriver(), maxPayloadBytes = 64, initialEpoch = epoch)

        val result = service.execute(request("recognition-fallback", DeviceAudioOperation.Listen(null)))

        assertEquals(DeviceAudioResult.Transcript("offline transcript", null, null), result)
        val settled = service.diagnostics().recentOperations.last()
        assertEquals(29L, settled.configurationRevision)
        assertEquals("automatic", settled.requestedSource)
        assertEquals("offline", settled.effectiveSource)
        assertEquals("systemUnavailable", settled.fallbackReason)
    }

    @Test
    fun teamVoiceRequiresALocalRouteAndForwardsTheOnDeviceRestriction() = runTest {
        val runtime = FakeRuntime()
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(runtime, driver, 64, epoch)
        val speech = DeviceAudioOperation.Synthesize("approved", null, null, null,
            AudioConfigurationV4(speech = AudioSpeechPreference(AudioSource.SYSTEM)), requireOnDeviceVoice = true)
        val rejected = service.execute(request("unpinned", speech)) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.InvalidRequest, rejected.error.kind)
        assertFalse(runtime.renderStarted.isCompleted)
        val result = service.execute(request("team-local", speech, routePolicy = DeviceAudioRoutePolicy.HOST_CONFIGURED_LOCAL_ONLY))
        assertTrue(result is DeviceAudioResult.Synthesized)
        assertTrue(runtime.onDeviceVoiceRequired)
        assertFalse(driver.playStarted.isCompleted)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun synthesizedFfiResultPreservesRuntimeRendererSampleRate() = runTest {
        val service = AndroidAudioServiceCore(
            runtime = FakeRuntime(renderSampleRateHz = 16_000),
            driver = FakeDriver(),
            maxPayloadBytes = 64,
            initialEpoch = epoch,
        )

        val result = service.execute(request("system-tts-actual-rate", DeviceAudioOperation.Synthesize("hello", null, null, null)))
        val ffi = AndroidAudioResultDtoMapper.toDto(result, maxPayloadBytes = 64)

        assertTrue(ffi is AudioOperationResultDto.Synthesized)
        assertEquals(16_000u, (ffi as AudioOperationResultDto.Synthesized).sampleRateHz)
    }

    @Test
    fun offloadMediaUsesPlaybackLeaseAndMakesCaptureBusyUntilStop() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)

        val started = service.execute(
            request("media-start", DeviceAudioOperation.OffloadMediaPlay("music", "content://media/song")),
        ) as DeviceAudioResult.OffloadMedia
        assertTrue(started.state.playing)
        assertEquals("content://media/song", driver.mediaTargets.values.single())
        assertEquals(1, service.diagnostics().activeLeaseCount)

        val capture = service.execute(
            request("media-capture", DeviceAudioOperation.StartRecording(16_000, "audio/m4a")),
        ) as DeviceAudioResult.Failed
        assertEquals(DeviceAudioErrorKind.Busy, capture.error.kind)

        val paused = service.execute(
            request("media-pause", DeviceAudioOperation.OffloadMediaControl("music", OffloadMediaCommand.PAUSE)),
        ) as DeviceAudioResult.OffloadMedia
        assertFalse(paused.state.playing)
        val pausedStatus = service.execute(request("media-status-paused", DeviceAudioOperation.Status(null))) as DeviceAudioResult.Status
        assertFalse(pausedStatus.playing)
        assertEquals(DeviceAudioReadiness.BUSY, service.capabilities().readiness[DeviceAudioOperationKind.RECORD])

        service.execute(request("media-stop", DeviceAudioOperation.OffloadMediaControl("music", OffloadMediaCommand.STOP)))
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertTrue(driver.events.any { it.startsWith("media-stop:") })
    }

    @Test
    fun offloadMediaLabelsAreScopedToSessionOwnerAndEndOwnerReleasesNativePlayer() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        val otherOwner = AudioOwnerKey.session("session-b")
        service.execute(request("owner-a-play", DeviceAudioOperation.OffloadMediaPlay("shared-label", "/music/a.mp3")))
        val activeLease = service.diagnostics().activeLeaseCount

        val wrongOwnerStop = service.execute(
            request(
                "owner-b-stop",
                DeviceAudioOperation.OffloadMediaControl("shared-label", OffloadMediaCommand.STOP),
                owner = otherOwner,
            ),
        ) as DeviceAudioResult.OffloadMedia
        assertFalse(wrongOwnerStop.state.playing)
        assertEquals("a different session cannot stop or release this owner’s player", activeLease, service.diagnostics().activeLeaseCount)
        assertTrue(driver.events.none { it.startsWith("media-stop:") })

        assertEquals(DeviceAudioResult.OwnerEnded, service.execute(request("owner-b-end", DeviceAudioOperation.EndOwner, owner = otherOwner)))
        assertEquals(1, service.diagnostics().activeLeaseCount)
        service.execute(request("owner-a-end", DeviceAudioOperation.EndOwner))
        assertEquals(0, service.diagnostics().activeLeaseCount)
        assertEquals(0, retainedLeaseEntries(service, "nativeStopCompletion"))
        assertTrue(driver.events.any { it.startsWith("media-stop:") })

        val reopened = service.execute(
            request("owner-a-reopen", DeviceAudioOperation.OffloadMediaPlay("shared-label", "/music/b.mp3")),
        )
        assertTrue("EndOwner allows the stable session owner to reopen", reopened is DeviceAudioResult.OffloadMedia)
    }

    @Test
    fun foregroundSpeechPreemptionDoesNotRetainStoppedPlaybackLedger() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch, serviceDispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler))
        service.execute(request("media-before-preemption", DeviceAudioOperation.OffloadMediaPlay("music", "/music/a.mp3")))

        val speech = launch {
            service.execute(
                request(
                    "foreground-speech",
                    DeviceAudioOperation.Speak("hello", null, null, null, foregroundUserInitiated = true),
                ),
            )
        }
        runCurrent()
        driver.playStarted.await()

        assertEquals(1, service.diagnostics().activeLeaseCount)
        assertEquals("preempted lease completion must be forgotten", 0, retainedLeaseEntries(service, "nativeStopCompletion"))
        assertEquals("preempted media session must be forgotten", 0, retainedLeaseEntries(service, "offloadMedia"))
        service.invalidate()
        speech.join()
        assertEquals(0, retainedLeaseEntries(service, "leaseOperations"))
        assertEquals(0, retainedLeaseEntries(service, "nativeStopCompletion"))
    }

    @Test
    fun staleMediaCompletionCannotReleaseReplacementSessionLease() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        service.execute(request("old-media", DeviceAudioOperation.OffloadMediaPlay("same", "/music/old.mp3")))
        val oldLeaseId = driver.mediaCompletions.keys.single()
        service.execute(request("stop-old-media", DeviceAudioOperation.OffloadMediaControl("same", OffloadMediaCommand.STOP)))

        service.execute(request("new-media", DeviceAudioOperation.OffloadMediaPlay("same", "/music/new.mp3")))
        val newLeaseId = driver.mediaCompletions.keys.maxOrNull()!!
        assertTrue(newLeaseId != oldLeaseId)
        assertTrue(driver.completeMedia(oldLeaseId, DeviceAudioError(DeviceAudioErrorKind.NativeFailure, "late old media error")))
        awaitMediaCallbacks(service)

        assertEquals(1, service.diagnostics().activeLeaseCount)
        val status = service.execute(
            request("status-new-media", DeviceAudioOperation.OffloadMediaControl("same", OffloadMediaCommand.STATUS)),
        ) as DeviceAudioResult.OffloadMedia
        assertTrue(status.state.playing)

        assertTrue(driver.completeMedia(newLeaseId))
        awaitMediaCallbacks(service)
        assertEquals(0, service.diagnostics().activeLeaseCount)
    }

    @Test
    fun mediaPlaybackFailureIsReportedToTheOwnerInsteadOfLookingLikeNormalCompletion() = runTest {
        val driver = FakeDriver()
        val service = AndroidAudioServiceCore(FakeRuntime(), driver, maxPayloadBytes = 64, initialEpoch = epoch)
        service.execute(request("failed-media", DeviceAudioOperation.OffloadMediaPlay("music", "/music/broken.mp3")))
        val leaseId = driver.mediaCompletions.keys.single()
        val failure = DeviceAudioError(DeviceAudioErrorKind.NativeFailure, "media decoder failed")

        assertTrue(driver.completeMedia(leaseId, failure))
        awaitMediaCallbacks(service)
        assertEquals(0, service.diagnostics().activeLeaseCount)
        val status = service.execute(
            request("failed-media-status", DeviceAudioOperation.OffloadMediaControl("music", OffloadMediaCommand.STATUS)),
        ) as DeviceAudioResult.Failed
        assertEquals(failure, status.error)

        service.execute(request("replacement-media", DeviceAudioOperation.OffloadMediaPlay("music", "/music/good.mp3")))
        val replacementStatus = service.execute(
            request("replacement-media-status", DeviceAudioOperation.OffloadMediaControl("music", OffloadMediaCommand.STATUS)),
        ) as DeviceAudioResult.OffloadMedia
        assertTrue(replacementStatus.state.playing)
    }

    private suspend fun awaitMediaCallbacks(service: AndroidAudioServiceCore) = withContext(Dispatchers.IO) {
        val deadline = System.nanoTime() + 2_000_000_000L
        while (service.diagnostics().pendingOperationCount != 0 && System.nanoTime() < deadline) {
            Thread.sleep(1)
        }
    }

    private fun retainedLeaseEntries(service: AndroidAudioServiceCore, fieldName: String): Int {
        val field = AndroidAudioServiceCore::class.java.getDeclaredField(fieldName)
        field.isAccessible = true
        return (field.get(service) as Map<*, *>).size
    }

    @Test
    fun modelDeletionExcludesConflictingWorkAndReleasesOnFailure() = runTest {
        val service = AndroidAudioServiceCore(FakeRuntime(), FakeDriver(), 64, epoch)
        val acquired = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        val deletion = async(Dispatchers.Default) {
            service.removeIdleModel(identity("delete"), "model") {
                acquired.complete(Unit)
                release.await(5, java.util.concurrent.TimeUnit.SECONDS)
            }
        }
        try {
            withContext(Dispatchers.Default) { withTimeout(5_000) { acquired.await() } }
            assertFalse(service.removeIdleModel(identity("competing"), "model") { error("busy") })
            assertTrue(service.removeIdleModel(identity("independent"), "other") { true })
        } finally {
            release.countDown()
        }
        assertTrue(deletion.await())
        assertFalse(service.removeIdleModel(identity("failed"), "model") { false })
        assertTrue(service.removeIdleModel(identity("retry"), "model") { true })
    }

    private fun request(
        id: String,
        operation: DeviceAudioOperation,
        owner: AudioOwnerKey = this.owner,
        routePolicy: DeviceAudioRoutePolicy = DeviceAudioRoutePolicy.DEFAULT,
    ) = DeviceAudioRequest(
        identity(id), owner, timeoutBudgetMs = null, maxPayloadBytes = 64, operation = operation,
        routePolicy = routePolicy,
    )

    private fun identity(id: String) = AudioOperationIdentity(id, generation = 1, serviceEpoch = epoch)

    private class FakeRuntime(
        private val events: MutableList<String> = mutableListOf(),
        private val snapshotRevision: Long = 0L,
        private val failSystemRender: Boolean = false,
        private val savedVoice: AudioVoiceSelection? = null,
        private val failSystemListen: Boolean = false,
        private val renderSampleRateHz: Int = 24_000,
        private val systemListenErrorCode: String? = null,
        private val savedConfiguration: AudioConfigurationV4? = null,
        private val micGranted: Boolean = true,
    ) : AudioServiceSpeechRuntime {
        val renderStarted = CompletableDeferred<Unit>()
        val renderCleaned = CompletableDeferred<Unit>()
        val renderCleanupStarted = CompletableDeferred<Unit>()
        val renderCleanupGate = CompletableDeferred<Unit>()
        var blockRender = false

        override fun configuration() = savedConfiguration ?: AudioConfigurationNormalizer.defaults.let {
            it.copy(speech = it.speech.copy(voice = savedVoice))
        }
        override fun configurationSnapshot() = VersionedAudioConfiguration(configuration(), snapshotRevision)
        override fun microphonePermissionGranted() = micGranted
        override fun resolveRecognition(
            configuration: AudioConfigurationV4,
            language: String?,
            systemStatusOverride: AudioReadiness?,
        ): AudioRouteResolution {
            val requested = RequestedAudioRoute(configuration.recognition.source, configuration.recognition.offlineModelId, null)
            if (configuration.recognition.source == AudioSource.AUTOMATIC && systemStatusOverride == AudioReadiness.UNAVAILABLE) {
                return AudioRouteResolution(
                    requested = requested,
                    effective = EffectiveAudioRoute(AudioSource.OFFLINE, "offline-stt", null),
                    status = AudioRouteStatus.READY,
                    reason = "ready",
                    fallbackReason = "systemUnavailable",
                )
            }
            return AudioRouteResolution(
                requested = requested,
                effective = EffectiveAudioRoute(AudioSource.SYSTEM, null, null),
                status = AudioRouteStatus.READY,
                reason = "ready",
            )
        }
        override fun openRealtimeSession(
            language: String?,
            configuration: AudioConfigurationV4,
            callbacks: RealtimeSpeechCallbacks,
        ): RealtimeSpeechSession {
            callbacks.onReady()
            callbacks.onPartial("partial")
            return object : RealtimeSpeechSession {
                private var closed = false
                override fun stop() {
                    if (closed) return
                    events += "recognizer-stop"
                    callbacks.onFinal("recognized after release")
                    callbacks.onClosed()
                    closed = true
                }
                override fun cancel() {
                    if (closed) return
                    events += "recognizer-cancel"
                    callbacks.onClosed()
                    closed = true
                }
                override fun close() = cancel()
            }
        }
        override fun resolveSpeech(
            configuration: AudioConfigurationV4,
            language: String?,
            voice: String?,
            rate: Float?,
            systemStatusOverride: AudioReadiness?,
        ): AudioRouteResolution {
            val resolved = resolveSpeechVoiceOverride(voice, configuration)
            val requested = RequestedAudioRoute(resolved.preference.source, resolved.preference.offlineModelId, resolved.voiceOverride ?: resolved.preference.voice)
            if (configuration.speech.source == AudioSource.AUTOMATIC && systemStatusOverride == AudioReadiness.UNAVAILABLE) {
                return AudioRouteResolution(
                    requested = requested,
                    effective = EffectiveAudioRoute(AudioSource.OFFLINE, "offline-tts", null),
                    status = AudioRouteStatus.READY,
                    reason = "ready",
                    fallbackReason = "systemUnavailable",
                )
            }
            return AudioRouteResolution(
                requested = requested,
                effective = EffectiveAudioRoute(AudioSource.SYSTEM, null, "default"),
                status = AudioRouteStatus.READY,
                reason = "ready",
            )
        }

        override suspend fun transcribe(language: String?, configuration: AudioConfigurationV4) =
            if (systemListenErrorCode != null) {
                SttResult.Err(systemListenErrorCode, "recognizer unavailable", true)
            } else if (failSystemListen && configuration.recognition.source == AudioSource.AUTOMATIC) {
                SttResult.Err("no_provider_configured", "system STT service disappeared before capture", false)
            } else {
                SttResult.Ok("offline transcript", language, null)
            }

        var onDeviceVoiceRequired = false
        override suspend fun render(
            text: String,
            language: String?,
            voice: String?,
            rate: Float?,
            maxPcmBytes: Int,
            configuration: AudioConfigurationV4,
            requireOnDeviceVoice: Boolean,
        ): Pair<ByteArray, Int> {
            onDeviceVoiceRequired = requireOnDeviceVoice
            renderStarted.complete(Unit)
            return try {
                if (blockRender) awaitCancellation()
                if (failSystemRender && configuration.speech.source == AudioSource.AUTOMATIC) {
                    throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "system renderer unavailable")
                }
                byteArrayOf(1, 0, 2, 0) to renderSampleRateHz
            } finally {
                withContext(NonCancellable) {
                    renderCleanupStarted.complete(Unit)
                    if (blockRender) renderCleanupGate.await()
                    events += "render-cleanup"
                    renderCleaned.complete(Unit)
                }
            }
        }

        private fun readyRoute(@Suppress("UNUSED_PARAMETER") kind: AudioProviderKind) = AudioRouteResolution(
            requested = RequestedAudioRoute(AudioSource.SYSTEM, null, null),
            effective = EffectiveAudioRoute(AudioSource.SYSTEM, null, "default"),
            status = AudioRouteStatus.READY,
            reason = "ready",
        )
    }

    private class FakeDriver(val events: MutableList<String> = mutableListOf()) : AndroidAudioDeviceDriver {
        var wavCaptures = 0
        var wavReadyGate: CompletableDeferred<Unit>? = null
        val wavStarting = CompletableDeferred<Unit>()
        var stoppedOnReady = false
        private var wavRegistered = false
        override fun finishWavCapture(lease: AudioLease) {
            if (wavRegistered) stoppedOnReady = true
        }
        var completePlayback = false
        override suspend fun captureWav(
            lease: AudioLease, maxPayloadBytes: Int, untilSilence: Boolean,
            onInputLevel: ((Float) -> Unit)?, onReady: () -> Unit,
        ): DeviceAudioCapture {
            wavCaptures++
            wavStarting.complete(Unit)
            wavReadyGate?.await()
            wavRegistered = true
            onReady()
            wavRegistered = false
            return DeviceAudioCapture(pcm16ToWav(byteArrayOf(1, 0), 16_000), "audio/wav")
        }
        val playStarted = CompletableDeferred<Unit>()
        val permissionWaitStarted = CompletableDeferred<Unit>()
        val nativeStopStarted = CompletableDeferred<Unit>()
        val nativeStopGate = CompletableDeferred<Unit>()
        val mediaCaptureStarted = CompletableDeferred<Unit>()
        val mediaCaptureReadyGate = CompletableDeferred<Unit>()
        val mediaCaptureExitGate = CompletableDeferred<Unit>()
        val mediaCaptureExited = CompletableDeferred<Unit>()
        val mediaCaptureStarts = AtomicInteger()
        var waitForPermissionGrant = false
        var blockNativeStop = false
        var failNativeStops = 0
        var nativeStopAttempts = 0
        var failMediaCaptureStart = false
        var failMediaPlaybackStart = false
        var failMediaCloseReceipt = false
        var blockMediaCaptureReady = false
        var blockMediaCaptureExit = false
        var captureStarted = false
        var recordingTermination: ((DeviceAudioError) -> Unit)? = null
        var recordingStops = 0
        var recordingBytes = byteArrayOf(9, 8)
        private var playbackStop: CompletableDeferred<Unit>? = null
        private var mayStartAfterPermission: (() -> Boolean)? = null
        val mediaCompletions = ConcurrentHashMap<Long, (DeviceAudioError?) -> Unit>()
        private val mediaStates = ConcurrentHashMap<Long, DeviceMediaPlaybackState>()
        val mediaTargets = ConcurrentHashMap<Long, String>()

        override suspend fun streamCaptureTimestamped(
            lease: AudioLease,
            format: RealtimePcmFormat,
            onChunk: suspend (RealtimePcmCaptureFrame) -> Unit,
            onReady: () -> Unit,
        ) {
            if (failMediaCaptureStart) {
                throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "test capture startup failure")
            }
            mediaCaptureStarts.incrementAndGet()
            mediaCaptureStarted.complete(Unit)
            try {
                if (blockMediaCaptureReady) {
                    withContext(NonCancellable) { mediaCaptureReadyGate.await() }
                }
                onReady()
                if (blockMediaCaptureExit) {
                    withContext(NonCancellable) { mediaCaptureExitGate.await() }
                }
                awaitCancellation()
            } finally {
                mediaCaptureExited.complete(Unit)
            }
        }

        override suspend fun streamMediaCapture(
            lease: AudioLease,
            format: RealtimePcmFormat,
            onChunk: suspend (RealtimePcmCaptureFrame) -> Unit,
            onReady: () -> Unit,
            closeReceipt: AndroidMediaNativeCloseReceipt,
        ) {
            try {
                streamCaptureTimestamped(lease, format, onChunk, onReady)
            } finally {
                if (failMediaCloseReceipt) closeReceipt.failNativeClose(IllegalStateException("test native release failed"))
                else closeReceipt.confirmNoResource()
            }
        }

        override suspend fun streamMediaPlayback(
            lease: AudioLease,
            format: RealtimePcmFormat,
            chunks: kotlinx.coroutines.channels.ReceiveChannel<RealtimePcmWrite>,
            onReady: () -> Unit,
            closeReceipt: AndroidMediaNativeCloseReceipt,
        ) {
            if (failMediaPlaybackStart) {
                closeReceipt.confirmNoResource()
                throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "test playback startup failure")
            }
            super<AndroidAudioDeviceDriver>.streamMediaPlayback(lease, format, chunks, onReady, closeReceipt)
        }

        override suspend fun startRecording(
            lease: AudioLease,
            sampleRateHz: Int,
            format: String,
            maxPayloadBytes: Int,
            onTerminated: (DeviceAudioError) -> Unit,
            mayStart: () -> Boolean,
        ): String {
            if (waitForPermissionGrant) {
                permissionWaitStarted.complete(Unit)
                mayStartAfterPermission = mayStart
                awaitCancellation()
            }
            if (!mayStart()) {
                events += "late-start-rejected"
                throw kotlinx.coroutines.CancellationException("stale microphone start")
            }
            recordingTermination = onTerminated
            captureStarted = true
            return "handle-${lease.leaseId}"
        }

        override suspend fun stopRecording(lease: AudioLease, handle: String, maxPayloadBytes: Int): DeviceAudioCapture {
            recordingStops += 1
            return DeviceAudioCapture(recordingBytes, "audio/m4a")
        }

        override suspend fun play(lease: AudioLease, pcm: ByteArray, sampleRateHz: Int): Long {
            playStarted.complete(Unit)
            if (completePlayback) return 42L
            val stopped = CompletableDeferred<Unit>()
            playbackStop = stopped
            try {
                stopped.await()
                throw kotlinx.coroutines.CancellationException("native playback stopped")
            } finally {
                events += "play-settled"
            }
        }

        override suspend fun playMedia(
            lease: AudioLease,
            target: String,
            mayStart: () -> Boolean,
            onTerminal: (DeviceAudioError?) -> Unit,
        ): DeviceMediaPlaybackState {
            if (!mayStart()) throw kotlinx.coroutines.CancellationException("stale media start")
            mediaTargets[lease.leaseId] = target
            mediaStates[lease.leaseId] = DeviceMediaPlaybackState(true, positionMs = 0, durationMs = 321)
            mediaCompletions[lease.leaseId] = onTerminal
            events += "media-start:${lease.leaseId}"
            return mediaStates.getValue(lease.leaseId)
        }

        override suspend fun controlMedia(lease: AudioLease, command: OffloadMediaCommand): DeviceMediaPlaybackState {
            val current = mediaStates[lease.leaseId]
                ?: throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.NotRecording, "media playback is unavailable"))
            val updated = when (command) {
                OffloadMediaCommand.PAUSE -> current.copy(playing = false)
                OffloadMediaCommand.RESUME -> current.copy(playing = true)
                OffloadMediaCommand.STATUS -> current
                OffloadMediaCommand.STOP -> current.copy(playing = false)
            }
            mediaStates[lease.leaseId] = updated
            return updated
        }

        override suspend fun stop(lease: AudioLease) {
            events += "native-stop"
            nativeStopAttempts += 1
            if (failNativeStops > 0) {
                failNativeStops -= 1
                throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.NativeFailure, "native stop failed"))
            }
            playbackStop?.complete(Unit)
            if (blockNativeStop) {
                nativeStopStarted.complete(Unit)
                withContext(NonCancellable) { nativeStopGate.await() }
            }
            if (mediaStates.remove(lease.leaseId) != null) events += "media-stop:${lease.leaseId}"
        }

        fun deliverLatePermissionGrant() {
            if (mayStartAfterPermission?.invoke() == true) captureStarted = true
            else events += "late-start-rejected"
        }

        fun completeMedia(leaseId: Long, error: DeviceAudioError? = null): Boolean = mediaCompletions[leaseId]?.let { callback ->
            callback(error)
            true
        } ?: false
    }
}
