package com.lingxi.code.conversation

import android.content.SharedPreferences
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.bindings.client.PromptModeDto
import com.lingxi.code.bindings.client.TurnRecoverySnapshotDto
import com.lingxi.code.bindings.client.TurnRecoveryStateDto
import com.lingxi.code.model.SessionMode
import com.lingxi.code.settings.LinuxRuntimeMode
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ConversationSourceRecoveryTest {
    @Test fun stoppedBeforeAdmissionClearsOnlyTheExactSessionAndTurn() {
        val store = DurableConversationTurnClientStore(FakeSharedPreferences(), "global#chat", initialSessionId = "session-a")
        store.begin("session-a", 42L)
        assertFalse(store.clearNotAdmitted("session-b", 42L))
        assertTrue(store.clearNotAdmitted("session-a", 41L))
        assertEquals(42L, store.load()?.turnId)
        assertTrue(store.clearNotAdmitted("session-a", 42L))
        assertEquals(null, store.load())
    }

    @Test fun onlyFailuresBeforeNativeSubmissionRestoreInput() = kotlinx.coroutines.test.runTest {
        var restored = 0
        var submitted = 0
        val failedPrepare = runCatching {
            submitDurableTurn(
                prepare = { error("checkpoint failed") },
                submit = { submitted++ },
                onNotAdmitted = { restored++ },
            )
        }
        assertTrue(failedPrepare.isFailure)
        assertEquals(1, restored)
        assertEquals(0, submitted)
        val unknownNativeResult = runCatching {
            submitDurableTurn(
                prepare = {},
                submit = { submitted++; error("native result unavailable") },
                onNotAdmitted = { restored++ },
            )
        }
        assertTrue(unknownNativeResult.isFailure)
        assertEquals(1, restored)
        assertEquals(1, submitted)
    }
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun pendingTakeoverForwardsWorkspaceAndRejectsChangedWriterPath() = kotlinx.coroutines.test.runTest {
        val spec = ConversationRecoverySpec(null, null, SessionMode.Chat, LinuxRuntimeMode.MobileLinux,
            workspaceKey = "global", transcriptPath = "/guest/original.jsonl")
        val pending = CompletableDeferred<ConversationSource?>()
        val delegate = object : ConversationSource {
            override val recoverySpec = spec.copy(transcriptPath = "/guest/other.jsonl")
            override val activeSessionState = MutableStateFlow<ActivatedSession?>(
                ActivatedSession("session-a", emptyList(), SessionActivationKind.Resumed, SessionMode.Chat))
            override val workspaceState = MutableStateFlow<com.lingxi.code.project.SessionWorkspaceState?>(
                com.lingxi.code.project.SessionWorkspaceState("session-a", "/guest", "/guest", emptyList(), "/guest/other.jsonl"))
        }
        val wrapper = RecoveringConversationSource(pending, DefaultConversationStrings, spec, releaseClaim = { true })
        try {
            pending.complete(delegate)
            // The wrapper forwards from Dispatchers.Default, independently of
            // runTest's virtual clock. Bound that cross-dispatcher wait in real time.
            val forwarded = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
                kotlinx.coroutines.withTimeout(3_000) { wrapper.workspaceState.first { it != null } }
            }
            assertEquals("/guest/other.jsonl", forwarded?.transcriptPath)
            assertTrue(runCatching { wrapper.awaitTurnTranscriptPath() }.isFailure)
        } finally { wrapper.close() }
    }
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun turnWaitsForExactSourceAndDurableSnapshotBeforeSubmission() = kotlinx.coroutines.test.runTest {
        val pathReady = CompletableDeferred<String>()
        val persistEntered = CompletableDeferred<Unit>()
        val persistFinished = CompletableDeferred<Unit>()
        val spec = ConversationRecoverySpec(null, null, SessionMode.Chat, LinuxRuntimeMode.MobileLinux,
            workspaceKey = "global", transcriptPath = "/guest/exact.jsonl")
        var snapshot: ConversationBackgroundSnapshot? = null
        var submitted = false
        val work = async {
            prepareTurnRecovery("session-a", 42L, { pathReady.await() }, { true }, { snapshot }) {
                assertEquals("/guest/exact.jsonl", it.recoverySpec?.transcriptPath)
                persistEntered.complete(Unit)
                persistFinished.await()
            }
            submitted = true
        }
        runCurrent()
        assertFalse(submitted)
        snapshot = ConversationBackgroundSnapshot("session-a", 42L, "Working", spec)
        pathReady.complete("/guest/exact.jsonl")
        runCurrent()
        assertTrue(persistEntered.isCompleted)
        assertFalse("Native submission must wait for durable storage", submitted)
        persistFinished.complete(Unit)
        work.await()
        assertTrue(submitted)
    }

    @Test fun turnRejectsAnUnmatchedRecoverySourceBeforeSubmission() = kotlinx.coroutines.test.runTest {
        val spec = ConversationRecoverySpec(null, null, SessionMode.Chat, LinuxRuntimeMode.MobileLinux,
            workspaceKey = "global", transcriptPath = "/guest/other.jsonl")
        var persisted = false
        val result = runCatching {
            prepareTurnRecovery("session-a", 42L, { "/guest/exact.jsonl" }, { true },
                { ConversationBackgroundSnapshot("session-a", 42L, "Working", spec) }) { persisted = true }
        }
        assertTrue(result.isFailure)
        assertFalse(persisted)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun pendingRecoveryForwardsPromptModeAndCompleteSubmission() = kotlinx.coroutines.test.runTest {
        val pending = CompletableDeferred<ConversationSource?>()
        val source = RecoveringConversationSource(
            pending,
            DefaultConversationStrings,
            ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux),
        )
        val delegate = RecordingRecoveredSource()
        val prompt = RecoveredPrompt(
            text = "echo \uD800",
            images = listOf(ImageRefDto("image/png", "AA==")),
            turnId = 42L,
            visualization = VisualizationRef("chart", 3u),
            mode = PromptModeDto.BASH,
        )
        try {
            val replies = async {
                source.submit(prompt.text, prompt.images, prompt.turnId, prompt.visualization, prompt.mode).toList()
            }
            runCurrent()
            assertFalse(replies.isCompleted)
            assertTrue(delegate.prompts.isEmpty())

            pending.complete(delegate)

            assertEquals(listOf(ReplyEvent.End), replies.await())
            assertEquals(listOf(prompt), delegate.prompts)
            source.submit("follow up", emptyList(), 43L, prompt.visualization).toList()
            assertEquals(RecoveredPrompt("follow up", emptyList(), 43L, prompt.visualization, null), delegate.prompts.last())
        } finally {
            source.close()
        }
    }

    @Test
    fun abandoningPendingUiDoesNotCloseTheServiceSourceWhenItArrives() = kotlinx.coroutines.test.runTest {
        val pending = CompletableDeferred<ConversationSource?>()
        val spec = ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux)
        val owner = ConversationHeadlessRecovery.RecoveryOwner(spec)
        owner.claimForUi()
        val wrapper = RecoveringConversationSource(pending, DefaultConversationStrings, spec) {
            owner.releaseToBackground()
            true
        }
        wrapper.close()
        assertFalse(owner.isClaimedByUi())
        val delegate = RecordingRecoveredSource()
        pending.complete(delegate)
        kotlinx.coroutines.delay(50)
        assertFalse(delegate.closed)
    }

    @Test
    fun recoveredSourcePreservesExactSlashIdentityAndResult() = kotlinx.coroutines.test.runTest {
        val delegate = RecordingRecoveredSource()
        val source = RecoveringConversationSource(
            CompletableDeferred<ConversationSource?>(delegate),
            DefaultConversationStrings,
            ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux),
        )
        val raw = "/skill\uD800 argument".toClientTextDto()
        val images = listOf(ImageRefDto(mediaType = "image/png", base64 = "cG5nLWltYWdl"))
        try {
            val commandSource: SlashCommandConversationSource = source
            var admissions = 0
            assertEquals(
                listOf(ReplyEvent.CommandOutput("done", false, 44uL)),
                commandSource.submitSlashCommand(raw, images, 44L, { error("unexpected rejection") }) {
                    admissions++
                    true
                }.toList(),
            )
            assertEquals(1, admissions)
            val cancelled = runCatching {
                commandSource.submitSlashCommand(raw, images, 45L, {}) { false }.toList()
            }
            assertTrue(cancelled.exceptionOrNull() is kotlinx.coroutines.CancellationException)
            assertEquals(listOf(Triple(raw, images, 44L)), delegate.slashCommands)
            assertTrue(delegate.prompts.isEmpty())
        } finally {
            source.close()
        }
    }

    @Test
    fun failedRecoveryTerminatesPromptAndSlashStreams() = kotlinx.coroutines.test.runTest {
        val source = RecoveringConversationSource(
            CompletableDeferred<ConversationSource?>().apply { complete(null) },
            DefaultConversationStrings,
            ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux),
        )
        try {
            val prompt = source.submit("echo hi", emptyList(), 45L, null, PromptModeDto.BASH).toList()
            var rejected = 0
            val slash = source.submitSlashCommand("/help".toClientTextDto(), emptyList(), 46L, { rejected++ }) {
                error("a failed recovery cannot enter native submission")
            }.toList()
            assertEquals(1, rejected)
            for (replies in listOf(prompt, slash)) {
                assertEquals(2, replies.size)
                assertTrue(replies.first() is ReplyEvent.Error)
                assertEquals(ReplyEvent.End, replies.last())
            }
        } finally {
            source.close()
        }
    }

    @Test
    fun failedRecoveryRejectsModelSelection() = kotlinx.coroutines.test.runTest {
        val source = RecoveringConversationSource(
            kotlinx.coroutines.CompletableDeferred<EngineConversationSource?>().apply { complete(null) },
            DefaultConversationStrings,
            ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux),
        )
        try {
            source.setModel("openai/gpt-5.6-sol")
            fail("expected unavailable engine to reject model selection")
        } catch (expected: IllegalStateException) {
            assertEquals("engine is not connected", expected.message)
        } finally {
            source.close()
        }
    }

    @Test
    fun recoveryScopeKeyUsesStableWorkspaceIdentityAndMode() {
        val chat = ConversationRecoverySpec(
            projectId = "weather",
            hostPath = "/same/path",
            sessionMode = SessionMode.Chat,
            linuxRuntimeMode = LinuxRuntimeMode.MobileLinux,
            workspaceKey = "app.weather",
        )
        val code = chat.copy(sessionMode = SessionMode.Code)

        assertEquals("app.weather#chat", chat.scopeKey)
        assertEquals("app.weather#code", code.scopeKey)
    }

    @Test
    fun retainedOwnerRequiresExactSessionSpaceAndModeEvenWhenItsCwdChanges() {
        val code = ConversationRecoverySpec(
            projectId = "weather", hostPath = "/same/path", sessionMode = SessionMode.Code,
            linuxRuntimeMode = LinuxRuntimeMode.MobileLinux, workspaceKey = "project.weather",
        )
        val chat = code.copy(sessionMode = SessionMode.Chat)
        val sessionId = "19587a33-0725-48db-abca-8a2aed345f6b"
        assertFalse(matchesRetainedConversationOwner(code, sessionId, chat, sessionId))
        assertTrue(matchesRetainedConversationOwner(code, sessionId, code.copy(hostPath = "/other/path"), sessionId))
        assertFalse(matchesRetainedConversationOwner(code, sessionId, code, "another"))
        assertFalse(matchesRetainedConversationOwner(code, sessionId, code.copy(workspaceKey = "project.other"), sessionId))
        assertFalse(matchesRetainedConversationOwner(code.copy(transcriptPath = "/guest/one"), sessionId,
            code.copy(transcriptPath = "/guest/two"), sessionId))
    }

    @Test
    fun durableTurnRecordsCoexistAndClearOnlyTheirExactOwner() {
        val preferences = FakeSharedPreferences()
        val first = DurableConversationTurnClientStore(preferences, "project.a#code", initialSessionId = "one")
        val second = DurableConversationTurnClientStore(preferences, "project.a#code", initialSessionId = "two")
        first.begin("one", 10L)
        second.begin("two", 10L)
        first.clear("one", 9L)
        first.clear("two", 10L)
        assertEquals(10L, first.load()?.turnId)
        assertEquals(10L, second.load()?.turnId)
        first.clear("one", 10L)
        assertEquals(null, first.load())
        assertEquals("two", second.load()?.sessionId)
        assertEquals(10L, second.load()?.turnId)
    }

    @Test
    fun conflictingRecoveryModesFailWithoutDeletingEitherCheckpoint() {
        val preferences = FakeSharedPreferences()
        val chat = DurableConversationTurnClientStore(preferences, "project.a#chat", initialSessionId = "one")
        val code = DurableConversationTurnClientStore(preferences, "project.a#code", initialSessionId = "one")
        chat.begin("one", 10L)
        assertEquals(SessionMode.Chat, DurableConversationTurnClientStore.ownerModeForSession(preferences, "project.a", "one"))
        code.begin("one", 20L)
        try {
            DurableConversationTurnClientStore.ownerModeForSession(preferences, "project.a", "one")
            fail("conflicting owner modes")
        } catch (_: IllegalStateException) {}
        assertEquals(10L, chat.load()?.turnId)
        assertEquals(20L, code.load()?.turnId)
    }

    @Test
    fun unboundOwnerCannotReadOrClearAnotherSessionsCheckpoint() {
        val preferences = FakeSharedPreferences()
        val existing = DurableConversationTurnClientStore(preferences, "project.a#code", initialSessionId = "one")
        val unbound = DurableConversationTurnClientStore(preferences, "project.a#code")
        existing.begin("one", 10L)

        assertEquals(null, unbound.load())
        unbound.clear()
        unbound.clear("one", 10L)
        assertEquals(10L, existing.load()?.turnId)
    }

    @Test
    fun nextTurnReplacesOnlyItsOwnersCheckpointAndIgnoresLateTerminal() {
        val preferences = FakeSharedPreferences()
        val first = DurableConversationTurnClientStore(preferences, "project.a#code", initialSessionId = "one")
        val second = DurableConversationTurnClientStore(preferences, "project.a#code", initialSessionId = "two")
        first.begin("one", 10L)
        second.begin("two", 20L)
        first.begin("one", 11L)

        assertEquals(11L, first.load()?.turnId)
        assertEquals(20L, second.load()?.turnId)
        first.clear("one", 10L)
        assertEquals(11L, first.load()?.turnId)
        assertEquals(20L, second.load()?.turnId)
    }

    @Test
    fun userStoppedProcessClearsAllOwnersBeforeRecordingTheExit() {
        val preferences = FakeSharedPreferences()
        val first = DurableConversationTurnClientStore(preferences, "project.a#code", initialSessionId = "one")
        val second = DurableConversationTurnClientStore(preferences, "global#chat", initialSessionId = "two")
        first.begin("one", 10L)
        second.begin("two", 11L)
        recordHandledProcessExit(preferences, 1234L, userRequested = true)
        assertEquals(null, first.load())
        assertEquals(null, second.load())
        assertEquals(1234L, preferences.getLong("handled_exit_timestamp", 0L))
    }

    @Test
    fun userStoppedProcessAlsoClearsAllServiceSnapshots() {
        val preferences = FakeSharedPreferences()
        preferences.edit().putString("snapshots", "[one,two]").commit()
        recordHandledServiceExit(preferences, 1234L, userRequested = true)
        assertEquals(null, preferences.getString("snapshots", null))
        assertEquals(1234L, preferences.getLong("handled_exit_timestamp", 0L))
    }

    @Test
    fun durableResumePolicyDistinguishesFreshUiRetainedTakeoverAndHeadless() {
        // A newly built UI source has no existing executor and must Resume.
        assertTrue(shouldResumeUiAttach(hadHeadlessExecutor = false, wasAlreadyUiOwned = false))
        assertTrue(shouldResumeDurableTurn(forceAttach = true, resumeOnUiAttach = true))
        // A retained source already has the process/headless executor; UI only
        // requests Attach from its current cursor and must not Resume again.
        assertFalse(shouldResumeUiAttach(hadHeadlessExecutor = true, wasAlreadyUiOwned = false))
        assertFalse(shouldResumeDurableTurn(forceAttach = true, resumeOnUiAttach = false))
        // A second Activity claim must not turn an existing UI owner into a
        // second Resume caller either.
        assertFalse(shouldResumeUiAttach(hadHeadlessExecutor = false, wasAlreadyUiOwned = true))
        // Cold headless recovery always has to Resume after Attach.
        assertTrue(shouldResumeDurableTurn(forceAttach = false, resumeOnUiAttach = false))
    }

    @Test
    fun pendingUiClaimKeepsColdResumeUntilHeadlessSourceRegisters() {
        val owner = ConversationHeadlessRecovery.RecoveryOwner(
            ConversationRecoverySpec(
                projectId = null,
                hostPath = null,
                sessionMode = SessionMode.Code,
                linuxRuntimeMode = LinuxRuntimeMode.MobileLinux,
            ),
        )

        owner.claimForUi()

        // No service executor has succeeded yet. A source registered after
        // this pending claim must therefore retain the UI's first Resume.
        assertFalse(owner.headlessExecutorActive)
        assertTrue(owner.uiAttachResumeRequired)
    }

    @Test
    fun secondUiClaimCannotOverwriteFirstInFlightResumeDisposition() {
        val owner = ConversationHeadlessRecovery.RecoveryOwner(
            ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux),
        )

        owner.claimForUi()
        // Models the first Activity's Attach suspended at the engine barrier.
        owner.claimForUi()
        assertTrue(owner.uiAttachResumeRequired)

        // Once the first Resume succeeds, later Activity claims are allowed
        // to observe the consumed requirement rather than replaying it.
        owner.uiAttachResumeRequired = false
        owner.claimForUi()
        assertFalse(owner.uiAttachResumeRequired)
    }

    @Test
    fun retainedLiveAndColdWaitingUseDifferentUiResumeDisposition() {
        val retainedOwner = ConversationHeadlessRecovery.RecoveryOwner(
            ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux),
        ).apply {
            // monitorExisting hands off a live parked question from the UI.
            headlessExecutorActive = true
        }
        retainedOwner.claimForUi()
        assertFalse(retainedOwner.uiAttachResumeRequired)

        val coldOwner = ConversationHeadlessRecovery.RecoveryOwner(
            ConversationRecoverySpec(null, null, SessionMode.Code, LinuxRuntimeMode.MobileLinux),
        )
        coldOwner.claimForUi()
        assertTrue(coldOwner.uiAttachResumeRequired)
    }

    @Test
    fun failedCancelPreservesDurableTurnIdentity() {
        val store = DurableConversationTurnClientStore(FakeSharedPreferences(), "scope")
        store.begin(sessionId = "session-a", turnId = 42L)

        try {
            submitTurnCancellation(PermissionIngress(MutableStateFlow(null))) {
                throw IllegalStateException("transport down")
            }
            fail("expected cancellation submission failure")
        } catch (expected: IllegalStateException) {
            assertEquals("transport down", expected.message)
        }

        assertEquals(42L, store.load()?.turnId)
    }

    @Test
    fun acceptedWrongTurnCancelPreservesActiveDurableTurnIdentity() {
        val store = DurableConversationTurnClientStore(FakeSharedPreferences(), "scope")
        store.begin(sessionId = "session-a", turnId = 42L)

        submitTurnCancellation(PermissionIngress(MutableStateFlow(null))) {
            // Simulates a stale notification route targeting some other turn.
        }

        assertEquals(42L, store.load()?.turnId)
    }

    @Test
    fun cancellationSubmissionAndCorrelatedTerminalClearPreserveIdentityUntilMatchingEvent() {
        val store = DurableConversationTurnClientStore(FakeSharedPreferences(), "scope")
        store.begin(sessionId = "session-a", turnId = 42L)

        val submitted = mutableListOf<ClientCommand>()
        submitTurnCancellation(PermissionIngress(MutableStateFlow(null))) {
            submitted += ClientCommand.Cancel(turnId = 42u)
        }

        assertEquals(listOf(ClientCommand.Cancel(turnId = 42u)), submitted)
        // A stale terminal from another session or turn must not erase the
        // checkpoint that the notification Stop just submitted against.
        store.clear(sessionId = "session-b", turnId = 42L)
        store.clear(sessionId = "session-a", turnId = 41L)
        assertEquals(42L, store.load()?.turnId)

        // Only the correlated terminal event clears the durable identity.
        store.clear(sessionId = "session-a", turnId = 42L)
        assertEquals(null, store.load())
    }

    @Test
    fun displayOnlySlashResultClearsOnlyItsMatchingDurableCheckpoint() {
        val store = DurableConversationTurnClientStore(FakeSharedPreferences(), "scope")
        store.begin(sessionId = "session-a", turnId = 42L)

        clearDurableSlashCommandCheckpoint(
            store,
            ClientEvent.SlashCommandResult(
                turnId = 41uL,
                display = "stale".toClientTextDto(),
                isError = true,
            ),
        )
        assertEquals(42L, store.load()?.turnId)
        clearDurableSlashCommandCheckpoint(
            store,
            ClientEvent.SlashCommandResult(
                turnId = null,
                display = "uncorrelated".toClientTextDto(),
                isError = true,
            ),
        )
        assertEquals(42L, store.load()?.turnId)

        clearDurableSlashCommandCheckpoint(
            store,
            ClientEvent.SlashCommandResult(
                turnId = 42uL,
                display = "handled".toClientTextDto(),
                isError = false,
            ),
        )
        assertEquals(null, store.load())
    }

    @Test
    fun attachOwnershipCoalescesSameCursorAndAllowsUiTakeover() {
        val coordinator = DurableAttachCoordinator()
        val request = DurableAttachRequest("session-a", 42L, 0L)

        assertTrue(coordinator.reserve(request, DurableAttachOwner.Headless))
        assertFalse(coordinator.reserve(request, DurableAttachOwner.Headless))

        coordinator.claimForUi()
        // A UI takeover is a distinct owner: it must attach its own collector
        // even when the service previously attached at cursor zero.
        assertTrue(coordinator.reserve(request, DurableAttachOwner.Ui))
        assertFalse(coordinator.reserve(request, DurableAttachOwner.Ui))
        assertFalse(coordinator.reserve(request, DurableAttachOwner.Headless))

        // A later UI cursor is a distinct replay request, while a released UI
        // owner lets service redelivery reclaim the same source.
        assertTrue(coordinator.reserve(request.copy(afterSequence = 3L), DurableAttachOwner.Ui))
        coordinator.releaseToHeadless()
        assertTrue(coordinator.reserve(request.copy(afterSequence = 3L), DurableAttachOwner.Headless))
    }

    @Test
    fun newUiOwnerReattachesEvenWhenItsCursorHasNotChanged() {
        val coordinator = DurableAttachCoordinator()
        val request = DurableAttachRequest("session-a", 42L, 7L)
        coordinator.claimForUi()
        assertTrue(coordinator.reserve(request, DurableAttachOwner.Ui))
        coordinator.releaseToHeadless()
        coordinator.claimForUi()
        assertTrue(coordinator.reserve(request, DurableAttachOwner.Ui))
        assertFalse(coordinator.reserve(request, DurableAttachOwner.Ui))
    }

    @Test
    fun coldResumedTerminalAttachSuppressesDuplicateAssistantAndToolReplay() {
        val gate = DurableTurnReplayGate()
        gate.noteAttachRequested(
            turnId = 88L,
            activation = ActivatedSession("session-a", emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code),
            afterSequence = 0L,
        )

        assertTrue(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.COMPLETED, 88u, 3u))))
        assertFalse(
            gate.shouldForward(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 1u,
                    eventJson = """{"type":"text_delta","text":"duplicate assistant"}""",
                ),
            ),
        )
        assertFalse(
            gate.shouldForward(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 2u,
                    eventJson = """{"type":"tool_use_result","id":"tool-1","tool":"shell","result_json":"{}","is_error":false}""",
                ),
            ),
        )
        assertTrue(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.COMPLETED, 88u, 3u))))
        assertTrue(
            gate.shouldForward(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 4u,
                    eventJson = """{"type":"text_delta","text":"future"}""",
                ),
            ),
        )
    }

    @Test
    fun coldResumedRunningAttachStillForwardsRetainedReplay() {
        val gate = DurableTurnReplayGate()
        gate.noteAttachRequested(
            turnId = 88L,
            activation = ActivatedSession("session-a", emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code),
            afterSequence = 0L,
        )

        assertTrue(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.RUNNING, 88u, 2u))))
        assertTrue(
            gate.shouldForward(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 1u,
                    eventJson = """{"type":"text_delta","text":"partial"}""",
                ),
            ),
        )
    }

    @Test
    fun terminalRecoveryStateRejectsOnlyLaterNonterminalStatesForItsExactOwner() {
        val session = "12345678-1234-1234-1234-123456789abc"
        for (terminal in listOf(TurnRecoveryStateDto.COMPLETED, TurnRecoveryStateDto.FAILED, TurnRecoveryStateDto.CANCELLED)) {
            val gate = DurableTurnReplayGate()
            val ended = ClientEvent.TurnRecoveryState(snapshot(terminal, 88u, 3u).copy(sessionId = session))
            assertTrue(gate.shouldForward(ended))
            // Repeated terminal confirmations remain available to the replay reducer.
            assertTrue(gate.shouldForward(ended))
            for (state in listOf(TurnRecoveryStateDto.RUNNING, TurnRecoveryStateDto.WAITING_FOR_USER, TurnRecoveryStateDto.PAUSED_RECOVERABLE)) {
                assertFalse(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(state, 88u, 3u).copy(
                    sessionId = session.uppercase(),
                ))))
            }
            assertTrue(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.PAUSED_RECOVERABLE, 89u, 3u).copy(sessionId = session))))
            assertTrue(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.PAUSED_RECOVERABLE, 88u, 3u).copy(sessionId = "session-b"))))
            assertTrue(DurableTurnReplayGate().shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.PAUSED_RECOVERABLE, 88u, 3u).copy(sessionId = session))))
        }
        // A recoverable pause itself does not bar a later running state.
        val paused = DurableTurnReplayGate()
        assertTrue(paused.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.PAUSED_RECOVERABLE, 88u, 3u))))
        assertTrue(paused.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.RUNNING, 88u, 3u))))
        val error = DurableTurnReplayGate()
        assertTrue(error.shouldForward(ClientEvent.Error(
            kind = com.lingxi.code.bindings.client.ErrorKindDto.TRANSPORT,
            message = "transport error".toClientTextDto(),
        )))
        assertTrue(error.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.PAUSED_RECOVERABLE, 88u, 3u))))
    }

    @Test
    fun concurrentRecoveryCallbacksCannotEnqueueTerminalBeforeAnEarlierPausedDecision() {
        val gate = DurableTurnReplayGate()
        val paused = ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.PAUSED_RECOVERABLE, 88u, 3u))
        val cancelled = ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.CANCELLED, 88u, 3u))
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val terminalStarted = java.util.concurrent.CountDownLatch(1)
        val terminalDone = java.util.concurrent.CountDownLatch(1)
        val queued = java.util.concurrent.ConcurrentLinkedQueue<ClientEvent>()
        val pauseThread = Thread {
            gate.forward(paused) {
                entered.countDown()
                check(release.await(5, java.util.concurrent.TimeUnit.SECONDS))
                queued.add(it)
            }
        }
        val terminalThread = Thread {
            terminalStarted.countDown()
            gate.forward(cancelled) { queued.add(it) }
            terminalDone.countDown()
        }
        try {
            pauseThread.start()
            assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
            terminalThread.start()
            assertTrue(terminalStarted.await(5, java.util.concurrent.TimeUnit.SECONDS))
            assertFalse(terminalDone.await(100, java.util.concurrent.TimeUnit.MILLISECONDS))
        } finally {
            release.countDown()
            pauseThread.join(5_000)
            if (terminalThread.isAlive) terminalThread.join(5_000)
        }
        assertFalse(pauseThread.isAlive)
        assertFalse(terminalThread.isAlive)
        assertEquals(listOf(paused, cancelled), queued.toList())
        assertFalse(gate.forward(paused) { queued.add(it) })
    }

    @Test
    fun terminalReplayIsNotSuppressedForAPartialRetainedTranscript() {
        val gate = DurableTurnReplayGate()
        gate.noteAttachRequested(
            turnId = 88L,
            activation = ActivatedSession("session-a", emptyList(), SessionActivationKind.Resumed,
                com.lingxi.code.model.SessionMode.Code, transcriptComplete = false),
            afterSequence = 0L,
        )
        assertTrue(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.COMPLETED, 88u, 2u))))
        assertTrue(gate.shouldForward(ClientEvent.TurnEventReplay("session-a", 88u, 1u,
            """{"type":"text_delta","text":"terminal output"}""")))
    }

    @Test
    fun sameVmCursorAttachDoesNotSuppressTerminalReplay() {
        val gate = DurableTurnReplayGate()
        gate.noteAttachRequested(
            turnId = 88L,
            activation = ActivatedSession("session-a", emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code),
            afterSequence = 2L,
        )

        assertTrue(gate.shouldForward(ClientEvent.TurnRecoveryState(snapshot(TurnRecoveryStateDto.COMPLETED, 88u, 3u))))
        assertTrue(
            gate.shouldForward(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 3u,
                    eventJson = """{"type":"text_delta","text":"live-tail"}""",
                ),
            ),
        )
    }

    private fun snapshot(
        state: TurnRecoveryStateDto,
        turnId: ULong,
        lastSequence: ULong,
    ) = TurnRecoverySnapshotDto(
        sessionId = "session-a",
        turnId = turnId,
        state = state,
        firstSequence = 1u,
        lastSequence = lastSequence,
        safeToResume = true,
        reason = null,
    )
}

private data class RecoveredPrompt(
    val text: String,
    val images: List<ImageRefDto>,
    val turnId: Long,
    val visualization: VisualizationRef?,
    val mode: PromptModeDto?,
)

private class RecordingRecoveredSource : ConversationSource, SlashCommandConversationSource {
    var closed = false
    val prompts = mutableListOf<RecoveredPrompt>()
    val slashCommands = mutableListOf<Triple<ClientTextDto, List<ImageRefDto>, Long>>()

    override fun submit(
        text: String,
        images: List<ImageRefDto>,
        turnId: Long,
        visualizationContext: VisualizationRef?,
        promptMode: PromptModeDto?,
    ): Flow<ReplyEvent> {
        prompts += RecoveredPrompt(text, images, turnId, visualizationContext, promptMode)
        return flowOf(ReplyEvent.End)
    }

    override fun submitSlashCommand(
        raw: ClientTextDto, images: List<ImageRefDto>, turnId: Long,
        onNotAdmitted: () -> Unit, tryBeginNative: () -> Boolean,
    ): Flow<ReplyEvent> {
        if (!tryBeginNative()) throw kotlinx.coroutines.CancellationException("Turn cancelled before submission")
        slashCommands += Triple(raw, images, turnId)
        return flowOf(ReplyEvent.CommandOutput("done", false, turnId.toULong()))
    }

    override fun close() { closed = true }
}

internal class FakeSharedPreferences : SharedPreferences {
    private val values = linkedMapOf<String, Any?>()

    override fun getAll(): MutableMap<String, *> = values.toMutableMap()

    override fun getString(key: String?, defValue: String?): String? =
        values[key] as? String ?: defValue

    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
        @Suppress("UNCHECKED_CAST")
        (values[key] as? MutableSet<String>) ?: defValues

    override fun getInt(key: String?, defValue: Int): Int = values[key] as? Int ?: defValue

    override fun getLong(key: String?, defValue: Long): Long = values[key] as? Long ?: defValue

    override fun getFloat(key: String?, defValue: Float): Float = values[key] as? Float ?: defValue

    override fun getBoolean(key: String?, defValue: Boolean): Boolean =
        values[key] as? Boolean ?: defValue

    override fun contains(key: String?): Boolean = values.containsKey(key)

    override fun edit(): SharedPreferences.Editor = Editor(values)

    override fun registerOnSharedPreferenceChangeListener(
        listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = Unit

    override fun unregisterOnSharedPreferenceChangeListener(
        listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = Unit

    private class Editor(
        private val values: MutableMap<String, Any?>,
    ) : SharedPreferences.Editor {
        private val pending = linkedMapOf<String, Any?>()
        private var clearRequested = false

        override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply {
            pending[key.orEmpty()] = value
        }

        override fun putStringSet(
            key: String?,
            values: MutableSet<String>?,
        ): SharedPreferences.Editor = apply {
            pending[key.orEmpty()] = values
        }

        override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply {
            pending[key.orEmpty()] = value
        }

        override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply {
            pending[key.orEmpty()] = value
        }

        override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply {
            pending[key.orEmpty()] = value
        }

        override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply {
            pending[key.orEmpty()] = value
        }

        override fun remove(key: String?): SharedPreferences.Editor = apply {
            pending[key.orEmpty()] = Removed
        }

        override fun clear(): SharedPreferences.Editor = apply {
            clearRequested = true
        }

        override fun commit(): Boolean {
            apply()
            return true
        }

        override fun apply() {
            if (clearRequested) values.clear()
            pending.forEach { (key, value) ->
                if (value === Removed) values.remove(key) else values[key] = value
            }
            pending.clear()
            clearRequested = false
        }
        private companion object {
            val Removed = Any()
        }
    }
}
