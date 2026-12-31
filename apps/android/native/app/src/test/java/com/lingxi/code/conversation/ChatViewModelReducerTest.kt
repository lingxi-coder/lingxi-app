package com.lingxi.code.conversation

import androidx.lifecycle.SavedStateHandle
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.bindings.client.SessionAgentSummaryDto
import com.lingxi.code.bindings.client.PromptModeDto
import com.lingxi.code.bindings.client.CostDto
import com.lingxi.code.bindings.client.HeadlineKindDto
import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.bindings.client.MessageBlockDto
import com.lingxi.code.bindings.client.MessageDto
import com.lingxi.code.bindings.client.PlanTaskDto
import com.lingxi.code.bindings.client.PlanTaskStateDto
import com.lingxi.code.bindings.client.TaskStatusDto
import com.lingxi.code.bindings.client.TaskRowDto
import com.lingxi.code.bindings.client.ToolHeaderDto
import com.lingxi.code.bindings.client.ToolResultDisplayDto
import com.lingxi.code.bindings.client.ToolVerbDto
import com.lingxi.code.bindings.client.TurnOutcomeDto
import com.lingxi.code.bindings.client.TurnRecoverySnapshotDto
import com.lingxi.code.bindings.client.TurnRecoveryStateDto
import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import com.lingxi.code.model.SessionRef
import com.lingxi.code.model.SessionRow
import com.lingxi.code.model.persistenceKey
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Reducer-level tests for [ChatViewModel] — the second half of the engine-path
 * coverage (the first being [ClientEventMapperTest]). These drive the `internal`
 * [ChatViewModel.reduce] directly with a stub source so no coroutine / engine is
 * involved: we assert the exact [ChatState] transition each [ReplyEvent] causes,
 * including the streaming-message accumulation that mirrors the iOS
 * `EngineConversationSource.appendDelta`.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelReducerTest {
    @Test fun onlyMatchingCompleteSnapshotsRetireStaleTasksAndKeepRacingMutations() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source = source)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code))
        fun refresh(): String {
            vm.refreshExecutionStatus()
            return checkNotNull(source.commands.filterIsInstance<ClientCommand.TaskList>().last().requestId)
        }
        vm.reduceClientEvent(ClientEvent.TaskRow(
            TaskRowDto("old", "shell", TaskStatusDto.RUNNING, "test".toClientTextDto(), null, null)))
        val failed = refresh()
        vm.reduceClientEvent(ClientEvent.TaskListComplete("stale", 0uL, null))
        vm.reduceClientEvent(ClientEvent.TaskListComplete(failed, 0uL, "unavailable"))
        assertTrue("old" in vm.state.value.activeBackgroundTaskIds)
        vm.reduceClientEvent(ClientEvent.TaskListComplete(refresh(), 1uL, null))
        assertTrue("old" in vm.state.value.activeBackgroundTaskIds)
        val current = refresh()
        vm.reduceClientEvent(ClientEvent.TaskLifecycle("""{"type":"system","subtype":"task_started","task_id":"new","task_type":"local_agent","description":"check"}"""))
        vm.reduceClientEvent(ClientEvent.TaskListComplete(current, 0uL, null))
        assertEquals(setOf("new"), vm.state.value.activeBackgroundTaskIds)
        assertEquals(setOf("new"), vm.state.value.backgroundTasks.keys)
        vm.reduceClientEvent(ClientEvent.TaskLifecycle("""{"type":"system","subtype":"task_updated","task_id":"new","patch":{"status":"completed"}}"""))
        vm.reduceClientEvent(ClientEvent.TaskLifecycle("invalid"))
        assertTrue(vm.state.value.activeBackgroundTaskIds.isEmpty())
        assertEquals("check", vm.state.value.backgroundTasks["new"]?.description)
    }

    @Test fun taskMessagesUseTheHumanRouteOnlyForLocalAgentsAndPreserveInput() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source = source)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code))
        vm.reduceClientEvent(ClientEvent.TaskRow(
            TaskRowDto("a", "local_agent", TaskStatusDto.RUNNING, "test".toClientTextDto(), null, null)))
        vm.reduceClientEvent(ClientEvent.TaskRow(
            TaskRowDto("b", "local_bash", TaskStatusDto.RUNNING, "shell".toClientTextDto(), null, null)))
        val text = "  continue\nnext line"
        assertFalse(vm.sendTaskMessage("a", " \n"))
        assertFalse(vm.sendTaskMessage("b", text))
        assertFalse(vm.sendTaskMessage("unknown", text))
        assertTrue(vm.sendTaskMessage("a", text))
        val command = ClientCommand.TaskMessage("a", text)
        assertTrue(requiresAiSharing(command))
        assertEquals(listOf(command), source.commands.filterIsInstance<ClientCommand.TaskMessage>())
        assertTrue(source.submitted.isEmpty())
    }

    @Test fun outputPollsReReadTheUnterminatedLineAndRecoverGaps() {
        fun chunk(text: String, lines: Int) = ClientEvent.TaskOutputChunk("a", text, lines.toULong(), false)
        val start = mergeTaskOutput(null, chunk("one\ntw", 2))
        assertEquals(1uL, start.nextOffset)
        val next = mergeTaskOutput(start, chunk("two\nthree", 3))
        assertEquals("one\ntwo\nthree", next.content)
        assertEquals(next, mergeTaskOutput(next, chunk("three", 3)))
        val gap = mergeTaskOutput(next, chunk("unknown", 9))
        assertTrue(gap.truncated)
        assertEquals(0uL, gap.nextOffset)
        assertEquals("unknown", gap.content)
        val tail = mergeTaskOutput(null, chunk("🙂" + "a".repeat(256 * 1024 - 1), 1))
        assertTrue(tail.truncated)
        assertEquals(256 * 1024 - 1, tail.content.length)
        assertTrue(tail.content.all { it == 'a' })
    }

    @Test fun reopeningInspectorDrainsPreviousReadBeforeFetchingAnotherOffset() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source = source)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code))
        runCurrent()
        vm.reduceClientEvent(ClientEvent.TaskRow(
            TaskRowDto("a", "shell", TaskStatusDto.RUNNING, "test".toClientTextDto(), null, null)))
        val abandoned = async { vm.readTaskOutput("a", 3uL) }
        runCurrent()
        abandoned.cancel()
        val reopened = async { vm.readTaskOutput("a", 0uL) }
        runCurrent()
        assertEquals(1, source.commands.filterIsInstance<ClientCommand.TaskOutput>().size)
        vm.reduceClientEvent(ClientEvent.TaskOutputChunk("a", "stale", 4uL, false))
        runCurrent()
        assertFalse(reopened.isCompleted)
        assertEquals(2, source.commands.filterIsInstance<ClientCommand.TaskOutput>().size)
        vm.reduceClientEvent(ClientEvent.TaskOutputChunk("a", "fresh", 1uL, false))
        assertEquals("fresh", reopened.await()?.content)
    }

    @Test fun taskInspectorMatchesRepliesAndOnlyStopsLiveTasks() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source = source)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code))
        runCurrent()
        vm.reduceClientEvent(ClientEvent.TaskRow(
            TaskRowDto("a", "shell", TaskStatusDto.RUNNING, "test".toClientTextDto(), null, null)))
        val page = async { vm.readTaskOutput("a", 3uL) }
        runCurrent()
        assertTrue(source.commands.contains(ClientCommand.TaskOutput("a", 3uL)))
        vm.reduceClientEvent(ClientEvent.TaskOutputChunk("b", "unrelated", 4uL, false))
        runCurrent()
        assertFalse(page.isCompleted)
        vm.reduceClientEvent(ClientEvent.TaskOutputChunk("a", "valid", 4uL, false))
        assertEquals("valid", page.await()?.content)
        vm.stopBackgroundTask("a")
        runCurrent()
        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("a", TaskStatusDto.COMPLETED, null, null))
        vm.stopBackgroundTask("a")
        vm.stopBackgroundTask("unknown")
        runCurrent()
        assertEquals(listOf(ClientCommand.TaskStop("a")), source.commands.filterIsInstance<ClientCommand.TaskStop>())
        assertNull(vm.readTaskOutput("unknown", 0uL))
    }

    @Test fun continuationReplacesOnlyTheLastAliasAndConsumesPrefixOnce() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("obsolete"))
        vm.reduceClientEvent(ClientEvent.AssistantBlockIdentity(1uL, "a"))
        vm.reduceClientEvent(ClientEvent.AssistantBlockIdentity(2uL, "b"))
        vm.reduce(ReplyEvent.Tombstone("a"))
        assertEquals("b", vm.state.value.streamingMessage?.transcriptUuid)
        vm.reduce(ReplyEvent.Continuation(listOf("b"), "part "))
        assertNull(vm.state.value.streamingMessage)
        vm.reduce(ReplyEvent.AssistantBlockStart)
        vm.reduce(ReplyEvent.Delta("two"))
        vm.reduce(ReplyEvent.AssistantBlockStart)
        assertEquals("part two", vm.state.value.streamingMessage?.text)
    }

    @Test fun pluginStatusesAndTransientNoticesAreIndependentAndSessionScoped() = runTest(dispatcher) {
        val vm = newVm()
        vm.reduceClientEvent(ClientEvent.UiStatus("a", "old".toClientTextDto()))
        vm.reduceClientEvent(ClientEvent.UiStatus("b", "other".toClientTextDto()))
        vm.reduceClientEvent(ClientEvent.UiStatus("a", "new".toClientTextDto()))
        vm.reduceClientEvent(ClientEvent.UiStatus("b", null))
        assertEquals(mapOf("a" to "new"), vm.state.value.pluginStatuses)
        vm.reduceClientEvent(ClientEvent.UiToast("a", "first".toClientTextDto(), 50uL))
        runCurrent()
        vm.reduceClientEvent(ClientEvent.UiNotify("b", "second".toClientTextDto()))
        testScheduler.advanceTimeBy(100)
        assertEquals("second", vm.state.value.pluginToast)
        testScheduler.advanceTimeBy(4000)
        assertNull(vm.state.value.pluginToast)
        vm.reduceClientEvent(ClientEvent.SessionEnded)
        assertTrue(vm.state.value.pluginStatuses.isEmpty())
    }

    @Test fun splitUtf16ReplyUsesOneLiveRowAndResetsAfterTurnEnd() {
        val vm = newVm()
        fun delta(vararg units: Int) = clientEventToReply(ClientEvent.TextDelta(
            ClientTextDto(codeUnits = units.map { it.toUShort() }),
        ))!!
        vm.reduce(delta(0x4E2D, 0xD83D))
        val row = vm.state.value.streamingMessage!!.id
        vm.reduce(delta(0xDE00))
        assertEquals(row, vm.state.value.streamingMessage!!.id)
        assertEquals("中😀", vm.state.value.streamingMessage!!.text)
        vm.reduce(delta(0xD83D))
        vm.reduce(ReplyEvent.End)
        vm.reduce(delta(0xDE00))
        assertEquals("\uDE00", vm.state.value.streamingMessage!!.text)
        assertFalse(row == vm.state.value.streamingMessage!!.id)
    }

    private open class ControlledNativePromptSource(
        initialIdentity: NativePromptIdentity?,
        private val store: DurableConversationTurnClientStore? = null,
    ) : ConversationSource, NativePromptReceiptSource {
        var identity = initialIdentity
        val active = MutableStateFlow<ActivatedSession?>(null)
        override val activeSessionState: StateFlow<ActivatedSession?> = active.asStateFlow()
        override val recoverySpec = if (store != null) ConversationRecoverySpec(
            null, null, com.lingxi.code.model.SessionMode.Chat,
            com.lingxi.code.settings.LinuxRuntimeMode.MobileLinux, workspaceKey = "global",
            transcriptPath = "/guest/session.jsonl",
        ) else null
        val entered = CompletableDeferred<Long>()
        val releaseSend = CompletableDeferred<Unit>()
        val cancelled = mutableListOf<Long?>()
        var cleared = 0

        override fun submitForComposer(
            text: String, images: List<ImageRefDto>, turnId: Long,
            visualizationContext: VisualizationRef?, promptMode: PromptModeDto?, onNotAdmitted: () -> Unit,
            tryBeginNative: () -> Boolean, bindNativeIdentity: (NativePromptIdentity) -> Boolean,
            onNativeResult: (Result<Unit>) -> Unit,
        ): Flow<ReplyEvent> = kotlinx.coroutines.flow.flow {
            val confirmed = checkNotNull(currentNativePromptIdentity())
            store?.begin(confirmed.sessionId, turnId)
            check(bindNativeIdentity(confirmed))
            check(tryBeginNative())
            entered.complete(turnId)
            try {
                submitWithReceipt(
                    submit = { releaseSend.await(); throw com.lingxi.code.bindings.client.ClientException.Rejected("turn_cancelled_before_admission") },
                    record = onNativeResult,
                )
            } catch (failure: com.lingxi.code.bindings.client.ClientException.Rejected) {
                emit(ReplyEvent.Error(failure.message))
            }
        }

        override suspend fun currentNativePromptIdentity(): NativePromptIdentity? = identity?.canonical()
        override suspend fun clearNotAdmitted(identity: NativePromptIdentity, turnId: Long): Boolean {
            if (identity.canonical() != currentNativePromptIdentity()) return false
            cleared++
            return store?.clearNotAdmitted(identity.sessionId, turnId) ?: true
        }
        override suspend fun cancel(turnId: Long?) { cancelled += turnId }
    }

    private class ControlledMainPromptSource(store: DurableConversationTurnClientStore) :
        ControlledNativePromptSource(null, store), DurableTranscriptSource {
        override suspend fun awaitTurnTranscriptPath(): String = "/guest/session.jsonl"
    }

    @Test fun firstPromptBindsStartedSessionBeforeNativeStopReceipt() = runTest(dispatcher) {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val sessionId = java.util.UUID.randomUUID().toString()
        val store = DurableConversationTurnClientStore(FakeSharedPreferences(), "global#chat", initialSessionId = sessionId)
        val source = ControlledMainPromptSource(store)
        val vm = ChatViewModel(source)
        var restored = 0
        assertEquals("new", vm.state.value.session.id)
        vm.send("original", images = listOf(ImageRefDto("image/png", "AQID")), onNotAdmitted = { restored++ })
        assertFalse(source.entered.isCompleted)

        val activated = ActivatedSession(sessionId, emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Chat)
        source.identity = NativePromptIdentity(sessionId)
        source.active.value = activated
        assertTrue(vm.applyActivatedSession(activated))
        runCurrent()
        val turnId = source.entered.await()
        assertEquals(turnId, store.load()?.turnId)
        assertEquals(1, vm.state.value.messages.count { it.role == Role.User })

        vm.cancel()
        runCurrent()
        assertEquals(listOf(turnId), source.cancelled)
        assertEquals(0, restored)
        source.releaseSend.complete(Unit)
        runCurrent()
        assertEquals(1, restored)
        assertNull(store.load())
        assertEquals(1, source.cleared)
        assertTrue(vm.state.value.messages.none { it.role == Role.User })
        assertNull(vm.state.value.error)
    }

    @Test fun sideStopReceiptRestoresOnlyItsOwnSideOwner() = runTest(dispatcher) {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val source = ControlledNativePromptSource(NativePromptIdentity("parent-a", "side-a"))
        val other = ControlledNativePromptSource(NativePromptIdentity("parent-a", "side-b"))
        val vm = ChatViewModel(source)
        val otherVm = ChatViewModel(other)
        var restored = 0
        vm.send("side original", images = listOf(ImageRefDto("image/png", "AQID")), onNotAdmitted = { restored++ })
        runCurrent()
        val turnId = source.entered.await()
        vm.cancel()
        runCurrent()
        assertEquals(listOf(turnId), source.cancelled)
        source.releaseSend.complete(Unit)
        runCurrent()
        assertEquals(1, restored)
        assertEquals(1, source.cleared)
        assertTrue(vm.state.value.messages.none { it.role == Role.User })
        assertEquals(0, other.cleared)
        assertTrue(otherVm.state.value.messages.isEmpty())
    }

    @Test fun pendingAuthoringBlocksOnlyItsOwnerAndPreservesRejectedInput() = runTest(dispatcher) {
        var readyA = false
        val submittedA = mutableListOf<String>()
        val submittedB = mutableListOf<String>()
        val sourceA = object : ConversationSource {
            override val turnAdmissionReady get() = readyA
            override fun submit(text: String): Flow<ReplyEvent> { submittedA += text; return flowOf(ReplyEvent.End) }
        }
        val sourceB = object : ConversationSource {
            override fun submit(text: String): Flow<ReplyEvent> { submittedB += text; return flowOf(ReplyEvent.End) }
        }
        val a = ChatViewModel(sourceA)
        val b = ChatViewModel(sourceB)
        a.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code))
        b.applyActivatedSession(ActivatedSession("session-b", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Chat))
        val image = ImageRefDto("image/png", "AQID")
        var rejected = 0
        a.send("original", images = listOf(image), onNotAdmitted = { rejected++ })
        b.send("other owner")
        runCurrent()
        assertEquals(1, rejected)
        assertTrue(submittedA.isEmpty())
        assertTrue(a.state.value.messages.none { it.role == Role.User })
        assertEquals(listOf("other owner"), submittedB)
        readyA = true
        a.send("original", images = listOf(image))
        runCurrent()
        assertEquals(listOf("original"), submittedA)
        assertEquals(listOf(image), a.state.value.messages.single { it.role == Role.User }.images)
    }

    @Test fun authoringRetryAndFailureStayWithTheOriginalOwner() = runTest(dispatcher) {
        val a = ChatViewModel(StubSource())
        val b = ChatViewModel(StubSource())
        val gate = CompletableDeferred<Unit>()
        var calls = 0
        a.installAuthoringRetry { calls++; gate.await() }
        a.reportAuthoringBindingFailure(IllegalStateException("A binding failed"))
        assertTrue(a.authoringRetryAvailable.value)
        assertFalse(b.authoringRetryAvailable.value)
        a.retryAuthoringBinding()
        a.retryAuthoringBinding()
        assertEquals(1, calls)
        assertFalse(a.authoringRetryAvailable.value)
        gate.complete(Unit)
        runCurrent()
        assertFalse(a.authoringRetryAvailable.value)
        assertFalse(b.authoringRetryAvailable.value)
    }

    @Test fun coldAuthoringFailureCanRetryTheSameOwnerWithoutAffectingAnother() = runTest(dispatcher) {
        val status = MutableStateFlow(ColdAuthoringRecoveryState.Preparing)
        val release = CompletableDeferred<Unit>()
        var attempts = 0
        val source = object : ConversationSource {
            override val coldAuthoringRecoveryState: StateFlow<ColdAuthoringRecoveryState> = status
            override val turnAdmissionReady get() = status.value == ColdAuthoringRecoveryState.Ready
            override suspend fun retryColdAuthoringRecovery() {
                attempts++
                status.value = ColdAuthoringRecoveryState.Preparing
                release.await()
                status.value = ColdAuthoringRecoveryState.Ready
            }
        }
        val owner = ChatViewModel(source)
        val other = ChatViewModel(StubSource())
        runCurrent()
        status.value = ColdAuthoringRecoveryState.Failed
        runCurrent()
        assertTrue(owner.authoringRetryAvailable.value)
        assertFalse(other.authoringRetryAvailable.value)
        owner.retryAuthoringBinding()
        runCurrent()
        assertEquals(1, attempts)
        assertSame(source, owner.engineSource.value)
        assertFalse(source.turnAdmissionReady)
        release.complete(Unit)
        runCurrent()
        assertTrue(source.turnAdmissionReady)
        assertFalse(owner.authoringRetryAvailable.value)
        assertFalse(other.authoringRetryAvailable.value)
    }

    @Test fun stoppingDuringCheckpointRestoresInputAndDoesNotSubmitLater() = runTest(dispatcher) {
        val checkpoint = CompletableDeferred<Unit>()
        var submitted = 0
        val source = object : ConversationSource, DurableTranscriptSource {
            override val recoverySpec = ConversationRecoverySpec(null, null, com.lingxi.code.model.SessionMode.Code,
                com.lingxi.code.settings.LinuxRuntimeMode.MobileLinux, transcriptPath = "/guest/session.jsonl")
            override suspend fun awaitTurnTranscriptPath(): String { checkpoint.await(); return "/guest/session.jsonl" }
            override fun submit(text: String): Flow<ReplyEvent> { submitted++; return flowOf(ReplyEvent.End) }
        }
        val vm = ChatViewModel(source)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code))
        var rejected = 0
        vm.send("original", images = listOf(ImageRefDto("image/png", "AQID")), onNotAdmitted = { rejected++ })
        assertEquals(1, vm.state.value.messages.size)
        vm.cancel()
        checkpoint.complete(Unit)
        runCurrent()
        assertEquals(1, rejected)
        assertEquals(0, submitted)
        assertTrue(vm.state.value.messages.none { it.role == Role.User })
    }

    @Test fun refusedCompactRetractsItsOwnRowAndPreservesEditedDraft() = runTest(dispatcher) {
        val gate = CompletableDeferred<Unit>()
        val source = object : ConversationSource {
            override suspend fun submitClientCommand(command: ClientCommand) {
                gate.await()
                throw com.lingxi.code.bindings.client.ClientException.Rejected("not admitted")
            }
        }
        val vm = ChatViewModel(source)
        var draft = "/compact"
        var revision = 0
        val failures = mutableListOf<String>()
        val restore = ComposerRestoreGate({ revision }, preserve = { failures += "/compact" }) { draft = "/compact" }
        vm.send(draft, onNotAdmitted = restore::rejected)
        draft = ""; revision++; restore.cleared()
        draft = "new"; revision++
        gate.complete(Unit)
        runCurrent()
        assertEquals("new", draft)
        assertEquals(listOf("/compact"), failures)
        assertTrue(vm.state.value.messages.none { it.text == "/compact" })
    }

    @Test fun failedRecoveryPreparationRemovesOnlyItsOptimisticRowAndAllowsRetry() = runTest(dispatcher) {
        val checkpoint = CompletableDeferred<Unit>()
        var failOnce = true
        val submitted = mutableListOf<String>()
        val source = object : ConversationSource, DurableTranscriptSource {
            override val recoverySpec = ConversationRecoverySpec(null, null, com.lingxi.code.model.SessionMode.Code,
                com.lingxi.code.settings.LinuxRuntimeMode.MobileLinux, transcriptPath = "/guest/session.jsonl")
            override suspend fun awaitTurnTranscriptPath(): String {
                if (failOnce) { checkpoint.await(); failOnce = false; error("checkpoint failed") }
                return "/guest/session.jsonl"
            }
            override fun submit(text: String): Flow<ReplyEvent> {
                submitted += text
                return flowOf(ReplyEvent.End)
            }
        }
        val vm = ChatViewModel(source)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code))
        val chip = VisualizationContextChip("widget", 3u, "chart")
        vm.restoreVisualizationDraft(chip)
        val image = ImageRefDto("image/png", "AQID")
        var draft = "original"
        var revision = 0
        var preserved = false
        val gate = ComposerRestoreGate({ revision }, preserve = { preserved = true }) {
            draft = "original"; vm.restoreVisualizationDraft(chip)
        }
        vm.send(draft, images = listOf(image), onNotAdmitted = gate::rejected)
        draft = ""; revision++; gate.cleared()
        draft = "new"; revision++; draft = ""; revision++
        assertEquals(listOf("original"), vm.state.value.messages.map { it.text })
        checkpoint.complete(Unit)
        runCurrent()
        assertTrue(preserved)
        assertTrue(submitted.isEmpty())
        assertTrue(vm.state.value.messages.isEmpty())
        vm.restoreVisualizationDraft(chip)
        vm.send("original", images = listOf(image))
        runCurrent()
        assertEquals(listOf("original"), submitted)
        assertEquals(1, vm.state.value.messages.count { it.role == Role.User })
        assertEquals(listOf(image), vm.state.value.messages.single { it.role == Role.User }.images)
    }

    private val dispatcher = UnconfinedTestDispatcher()

    @Before fun setMain() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() = Dispatchers.resetMain()

    /** A source that supplies an empty transcript and never streams (reduce is driven directly). */
    private class StubSource(
        private val seededMessages: List<Message> = emptyList(),
    ) : ConversationSource {
        var closed = false
        override fun initialMessages(): List<Message> = seededMessages
        override fun submit(text: String): Flow<ReplyEvent> = emptyFlow()
        override fun close() {
            closed = true
        }
    }

    /**
     * A source that records every [submit]/[cancel] and never terminates its
     * stream on its own — so the ViewModel stays in the streaming state, letting
     * the overlapping-submit guard and the cancel reset be asserted.
     */
    private class RecordingSource : ConversationSource, SlashCommandConversationSource {
        override suspend fun refreshExecutionStatus(requestId: String) {
            submitClientCommand(ClientCommand.TaskList(null, requestId))
        }
        override val canWithdrawQueuedPrompt = true
        val withdrawals = mutableListOf<Long>()
        var withdrawalReceipt = true
        override suspend fun withdrawQueuedPrompt(expectedSessionId: String, turnId: Long): Boolean {
            withdrawals += turnId
            return withdrawalReceipt
        }
        val submitted = mutableListOf<String>()
        val pending = mutableListOf<List<UShort>>()
        val commands = mutableListOf<ClientCommand>()
        val slashRequests = mutableListOf<Pair<List<UShort>, Long>>()
        val slashImageRequests = mutableListOf<List<ImageRefDto>>()
        val cancelledTurnIds = mutableListOf<Long?>()
        var submittedTurnId: Long? = null
        val submittedPromptModes = mutableListOf<PromptModeDto?>()
        var cancelCount = 0
        private val never = MutableSharedFlow<ReplyEvent>()
        /** Drivable so a test can make a permission request arrive and settle. */
        val permissions = MutableStateFlow<PermissionPromptState?>(null)
        override val pendingPermission: StateFlow<PermissionPromptState?> get() = permissions.asStateFlow()
        override fun initialMessages(): List<Message> = emptyList()
        override fun submit(text: String): Flow<ReplyEvent> {
            submitted += text
            return never.asSharedFlow() // a turn that streams forever until cancelled
        }
        override suspend fun submitClientCommand(command: ClientCommand) {
            commands += command
            if (command is ClientCommand.SendPrompt) pending += command.text.codeUnits.toList()
        }
        override fun submitSlashCommand(
            raw: ClientTextDto, images: List<ImageRefDto>, turnId: Long,
            onNotAdmitted: () -> Unit, tryBeginNative: () -> Boolean,
        ): Flow<ReplyEvent> {
            if (!tryBeginNative()) throw kotlinx.coroutines.CancellationException("Turn cancelled before submission")
            slashRequests += raw.codeUnits.toList() to turnId
            slashImageRequests += images
            return never.asSharedFlow()
        }
        override fun submit(
            text: String,
            images: List<ImageRefDto>,
            turnId: Long,
        ): Flow<ReplyEvent> {
            submittedTurnId = turnId
            return submit(text)
        }
        override fun submit(
            text: String,
            images: List<ImageRefDto>,
            turnId: Long,
            visualizationContext: VisualizationRef?,
            promptMode: PromptModeDto?,
        ): Flow<ReplyEvent> {
            submittedTurnId = turnId
            submittedPromptModes += promptMode
            return submit(text)
        }
        override suspend fun cancel(turnId: Long?) {
            cancelCount++
            cancelledTurnIds += turnId
        }
    }

    private class RecordingBackgroundExecution : ConversationBackgroundExecution {
        val activeStates = mutableListOf<Boolean>()
        val finishedTasks = mutableListOf<Triple<String, String?, Boolean>>()
        val armedPermissions = mutableListOf<Pair<ULong, String>>()
        val settledPermissions = mutableListOf<ULong>()

        override fun setTurnActive(active: Boolean) {
            if (activeStates.lastOrNull() != active) activeStates += active
        }

        override fun notifyTaskFinished(
            snapshot: ConversationBackgroundSnapshot,
            taskId: String,
            label: String?,
            failed: Boolean,
        ) {
            finishedTasks += Triple(taskId, label, failed)
        }

        override fun notifyPermissionRequested(
            snapshot: ConversationBackgroundSnapshot,
            requestId: ULong,
            toolName: String,
        ) {
            armedPermissions += requestId to toolName
        }

        override fun settlePermission(requestId: ULong) {
            settledPermissions += requestId
        }
    }

    /**
     * Records session-control ordering and lets a test hold engine cancellation
     * open. Session switches must not submit Resume/New until this gate opens.
     */
    private class SessionControlSource(
        private val cancelGate: CompletableDeferred<Unit> = CompletableDeferred(Unit),
        private val resumeFailure: Throwable? = null,
    ) : ConversationSource {
        val operations = mutableListOf<String>()
        val active = MutableStateFlow<ActivatedSession?>(null)
        val workspace = MutableStateFlow<com.lingxi.code.project.SessionWorkspaceState?>(null)
        override val workspaceState = workspace.asStateFlow()
        private val never = MutableSharedFlow<ReplyEvent>()
        var submitCount = 0
        var closed = false

        override fun submit(text: String): Flow<ReplyEvent> {
            submitCount++
            return never.asSharedFlow()
        }
        override val activeSessionState = active.asStateFlow()

        override suspend fun cancel() {
            operations += "cancel"
            cancelGate.await()
        }

        override suspend fun resumeSession(uuid: String) {
            operations += "resume:$uuid"
            resumeFailure?.let { throw it }
        }

        override suspend fun newSession() { operations += "new" }
        override suspend fun newSession(cwd: String) { operations += "new:$cwd" }

        override fun close() {
            closed = true
        }
    }

    /**
     * A source whose reply stream is a hot [MutableSharedFlow] the test drives by
     * hand — so a turn can be left mid-stream, the session switched, and a STALE
     * event then pushed to prove the orphaned-turn guard drops it.
     */
    private class EmittingSource(
        private val initial: List<Message> = emptyList(),
    ) : ConversationSource {
        val stream = MutableSharedFlow<ReplyEvent>(extraBufferCapacity = 16)
        val active = MutableStateFlow<ActivatedSession?>(null)
        var cancelCount = 0
        override fun initialMessages(): List<Message> = initial
        override fun submit(text: String): Flow<ReplyEvent> = stream.asSharedFlow()
        override val activeSessionState = active.asStateFlow()
        override suspend fun cancel() { cancelCount++ }
        override suspend fun resumeSession(uuid: String) {
            active.value = ActivatedSession(uuid, emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code)
        }
        override suspend fun newSession() {
            active.value = ActivatedSession("new-engine", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code)
        }
    }

    private class DurableAttachSource : ConversationSource {
        val active = MutableStateFlow<ActivatedSession?>(null)
        val attachRequests = mutableListOf<Long>()
        val submitted = mutableListOf<String>()
        val discarded = mutableListOf<Long>()

        override val activeSessionState = active.asStateFlow()
        override fun submit(text: String): Flow<ReplyEvent> {
            submitted += text
            return emptyFlow()
        }

        override suspend fun attachDurableTurnForUi(afterSequence: Long) {
            attachRequests += afterSequence
        }

        override suspend fun discardDurableTurn(turnId: Long) {
            discarded += turnId
        }
    }

    /** Uses the same owner-local recovery gate and event stream as the native source. */
    private class GuardedRecoverySource : ConversationSource {
        val active = MutableStateFlow<ActivatedSession?>(null)
        private val events = MutableSharedFlow<ClientEvent>(extraBufferCapacity = 16)
        private val gate = DurableTurnReplayGate()
        override val activeSessionState = active.asStateFlow()
        override val clientEvents: Flow<ClientEvent> = events.asSharedFlow()
        fun publish(event: ClientEvent): Boolean = gate.forward(event, events::tryEmit)
    }

    private class FailingDurableAttachSource : ConversationSource {
        val active = MutableStateFlow<ActivatedSession?>(null)
        val events = MutableSharedFlow<ClientEvent>(extraBufferCapacity = 16)
        val discarded = mutableListOf<Long>()
        val submitted = mutableListOf<String>()
        val sessionOperations = mutableListOf<String>()

        override val activeSessionState = active.asStateFlow()
        override val clientEvents: Flow<ClientEvent> = events.asSharedFlow()
        override fun submit(text: String): Flow<ReplyEvent> {
            submitted += text
            return emptyFlow()
        }

        override suspend fun attachDurableTurnForUi(afterSequence: Long) {
            val paused = TurnRecoverySnapshotDto(
                sessionId = "session-a",
                turnId = 94u,
                state = TurnRecoveryStateDto.PAUSED_RECOVERABLE,
                firstSequence = 0u,
                lastSequence = 1u,
                safeToResume = true,
                reason = "paused",
            )
            events.tryEmit(ClientEvent.TurnRecoveryState(paused))
            events.tryEmit(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 94u,
                    sequence = 1u,
                    eventJson = """{"type":"tool_use_started","id":"read-1","tool":"Read","input_json":"{}"}""",
                ),
            )
            throw DurableAttachFailure(
                turnId = 94L,
                phase = "resume",
                cause = IllegalStateException("resume failed"),
            )
        }

        override suspend fun discardDurableTurn(turnId: Long) {
            discarded += turnId
        }

        override suspend fun resumeSession(uuid: String) {
            sessionOperations += "resume:$uuid"
        }

        override suspend fun newSession() {
            sessionOperations += "new"
        }
    }

    private class CloseTrackingSource : ConversationSource {
        var closeCount = 0
        var newSessionCount = 0
        override fun submit(text: String): Flow<ReplyEvent> = emptyFlow()
        override suspend fun newSession() {
            newSessionCount++
        }
        override fun close() {
            closeCount++
        }
    }

    @Test fun busyCompactRefusalPreservesStreamingAndAutomaticCompaction() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        vm.send("working")
        runCurrent()
        vm.reduceClientEvent(ClientEvent.CompactionStatus(phase = "summarizing", error = null))
        val before = vm.state.value
        vm.send("/compact")
        assertNotNull(vm.state.value.compactRejectionId)
        assertEquals(before.messages, vm.state.value.messages)
        assertEquals(before.compaction, vm.state.value.compaction)
        vm.reduceClientEvent(ClientEvent.Error(
            kind = com.lingxi.code.bindings.client.ErrorKindDto.PROTOCOL,
            message = "cannot compact the session while a turn is in flight".toClientTextDto(),
        ))
        assertTrue(vm.state.value.streaming)
        assertNull(vm.state.value.error)
        assertEquals(before.agentRun, vm.state.value.agentRun)
        assertEquals(before.compaction, vm.state.value.compaction)
        assertTrue(source.commands.none { it is ClientCommand.ForceCompact })
        vm.dismissCompactRejection()
        assertNull(vm.state.value.compactRejectionId)
    }

    @Test
    fun withdrawingQueuedInputRestoresOnlyThatDraftAndNeverCancelsTheOwner() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source = source)
        vm.send("same text")
        runCurrent()
        var revision = 1
        var preserved = 0
        var restored = 0
        val gate = ComposerRestoreGate({ revision }, { preserved++ }) { restored++ }
        vm.send("same text", onNotAdmitted = gate::rejected)
        gate.cleared()
        runCurrent()
        val queued = vm.state.value.editableQueuedPrompts.keys.single()
        revision++
        vm.withdrawQueuedPrompt(queued)
        vm.withdrawQueuedPrompt(queued)
        runCurrent()
        assertEquals(listOf(queued), source.withdrawals)
        assertEquals(1, preserved)
        assertEquals(0, restored)
        assertTrue(vm.state.value.editableQueuedPrompts.isEmpty())
        assertEquals("same text", vm.state.value.messages.single().text)
        assertTrue(vm.state.value.streaming)
        assertEquals(0, source.cancelCount)
    }

    @Test
    fun claimedQueuedInputsCannotBeWithdrawnOrRestored() = runTest(dispatcher) {
        val source = RecordingSource().apply { withdrawalReceipt = false }
        val vm = ChatViewModel(source = source)
        vm.send("active")
        runCurrent()
        var restored = false
        vm.send("late", onNotAdmitted = { restored = true })
        runCurrent()
        val late = vm.state.value.editableQueuedPrompts.keys.single()
        vm.withdrawQueuedPrompt(late)
        runCurrent()
        assertFalse(restored)
        assertTrue(vm.state.value.editableQueuedPrompts.isEmpty())
        assertEquals(2, vm.state.value.messages.size)
        assertTrue(vm.state.value.streaming)
        assertEquals(0, source.cancelCount)
    }

    @Test
    fun userTranscriptIdentityUsesExactSubmittedTurnAndNeverTextMatching() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source = source)
        vm.send("same text")
        runCurrent()
        val firstTurn = checkNotNull(source.submittedTurnId)
        vm.send("same text")
        runCurrent()
        val queuedTurn = source.commands.filterIsInstance<ClientCommand.SendPrompt>().last().turnId!!
        val uuid = "f4e89fba-1c3d-4a5c-9a6d-1b75d92ca85f"
        vm.reduceClientEvent(ClientEvent.UserTranscriptRowIdentity("client-turn:$queuedTurn", uuid))
        assertNull(vm.state.value.messages.first().transcriptUuid)
        assertEquals(uuid, vm.state.value.messages.last().transcriptUuid)
        vm.reduceClientEvent(ClientEvent.UserTranscriptRowIdentity("client-turn:$firstTurn", "9d34f2be-a1b2-42fa-bcde-2fe8d407f1ab"))
        assertEquals("9d34f2be-a1b2-42fa-bcde-2fe8d407f1ab", vm.state.value.messages.first().transcriptUuid)
    }

    @Test
    fun coalescedUserIdentityMapsEveryExplicitMemberToken() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source = source)
        vm.send("first")
        runCurrent()
        val firstTurn = checkNotNull(source.submittedTurnId)
        vm.send("second")
        runCurrent()
        val queuedTurn = source.commands.filterIsInstance<ClientCommand.SendPrompt>().last().turnId!!
        val uuid = "f4e89fba-1c3d-4a5c-9a6d-1b75d92ca85f"
        vm.reduceClientEvent(ClientEvent.UserTranscriptRowIdentity("client-turn:$firstTurn,$queuedTurn", uuid))
        assertTrue(vm.state.value.messages.all { it.transcriptUuid == uuid })
    }

    @Test fun fixedScheduleNoticeArrivesBeforeTurnWithoutLoopFoldMarker() {
        val vm = newVm()
        vm.reduceClientEvent(ClientEvent.ScheduledTaskFire("Fixed task is ready"))
        val message = vm.state.value.messages.single()
        assertEquals("Fixed task is ready", message.text)
        assertEquals(null, message.loopWakeupStreak)
        assertTrue(message.loopFoldedItemIds.isEmpty())
        assertFalse(vm.state.value.streaming)
        vm.reduceClientEvent(ClientEvent.SystemNotice("Scheduled task text is still turn-scoped".toClientTextDto(), false))
        assertEquals(listOf(message), vm.state.value.messages)
    }

    @Test fun outOfBandErrorNoticeSurfacesWithoutStartingAnInferenceTurn() {
        val vm = newVm()
        vm.reduceClientEvent(ClientEvent.SystemNotice("Media route unavailable".toClientTextDto(), true))
        assertEquals("Media route unavailable", vm.state.value.error?.message)
        assertFalse(vm.state.value.streaming)
        assertTrue(vm.state.value.messages.isEmpty())
    }

    @Test fun outOfBandInformationalNoticeDoesNotBecomeAHostError() {
        val vm = newVm()
        val before = vm.state.value
        vm.reduceClientEvent(ClientEvent.SystemNotice("Turn-scoped information".toClientTextDto(), false))
        assertEquals(before, vm.state.value)
    }

    @Test fun activeTurnErrorNoticeKeepsExistingReplyStreamMappingWithoutDuplicateHostError() = runTest(dispatcher) {
        val vm = ChatViewModel(RecordingSource())
        vm.send("working")
        runCurrent()
        val event = ClientEvent.SystemNotice("Media route unavailable".toClientTextDto(), true)
        vm.reduceClientEvent(event)
        assertNull(vm.state.value.error)
        assertTrue(vm.state.value.streaming)
        vm.reduce(clientEventToReply(event)!!)
        assertEquals("Media route unavailable", vm.state.value.statusLine)
        assertNull(vm.state.value.error)
    }

    @Test fun loopFoldDoesNotHideAShellFromBeforeTheFire() {
        val vm = newVm()
        vm.reduce(ReplyEvent.ShellTool(ShellToolUpdate.Started("old", "pwd", null)))
        vm.reduceClientEvent(ClientEvent.LoopWakeup("first", null, 0u, 0uL))
        vm.reduceClientEvent(ClientEvent.LoopWakeup("second", null, 1u, 1uL))
        assertTrue(buildChatRenderItems(vm.state.value).any { it.key == "shell-old" })
    }

    @Test fun loopWakeupFoldsQuietRowsOutsideTheTurnStream() {
        val vm = newVm()
        vm.reduceClientEvent(ClientEvent.LoopWakeup("first", null, 0u, 0uL))
        assertEquals("first", vm.state.value.messages.last().text)
        vm.reduceClientEvent(ClientEvent.LoopWakeup("second", "healthy", 1u, 1uL))
        assertEquals(listOf("second", "healthy"), buildChatRenderItems(vm.state.value)
            .filterIsInstance<ChatRenderItem.Message>().map { it.message.text })
        vm.reduceClientEvent(ClientEvent.LoopWakeup("third", "still healthy", 2u, 1uL))
        assertEquals(listOf("third", "still healthy"), buildChatRenderItems(vm.state.value)
            .filterIsInstance<ChatRenderItem.Message>().map { it.message.text })
        assertEquals(5, vm.state.value.messages.size)
        vm.reduceClientEvent(ClientEvent.LoopWakeup("actionable", null, 0u, 0uL))
        assertEquals(3, buildChatRenderItems(vm.state.value).filterIsInstance<ChatRenderItem.Message>().size)
    }

    @Test fun reconnectReplacesItsDetailsAndClearsWhenOutputResumes() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Retry("offline", 1, 5, 1000))
        assertEquals(AgentRetryState("offline", 1, 5), vm.state.value.agentRun?.retry)
        vm.reduce(ReplyEvent.Retry("transport error", 2, 5, 2000))
        assertEquals(AgentRetryState("transport error", 2, 5), vm.state.value.agentRun?.retry)
        assertTrue(vm.state.value.agentRun?.notices.orEmpty().isEmpty())
        vm.reduce(ReplyEvent.Delta("recovered"))
        assertNull(vm.state.value.agentRun?.retry)
        assertNull(vm.state.value.statusLine)
    }

    @Test fun reconnectClearsWhenTheTurnEndsOrFails() {
        for (terminal in listOf(ReplyEvent.End, ReplyEvent.Error("failed"))) {
            val vm = newVm()
            vm.reduce(ReplyEvent.Retry("offline", 1, 5, 1000))
            vm.reduce(terminal)
            assertNull(vm.state.value.agentRun?.retry)
        }
    }

    private fun newVm() = ChatViewModel(StubSource())

    @Test
    fun storagePauseFollowsEngineConfirmationAndSessionEnd() {
        val vm = newVm()
        vm.reduceClientEvent(ClientEvent.SessionStorageState(true))
        vm.reduce(ReplyEvent.End)
        assertTrue(vm.state.value.storagePaused)
        vm.reduceClientEvent(ClientEvent.SessionStorageState(false))
        assertFalse(vm.state.value.storagePaused)
        vm.reduceClientEvent(ClientEvent.SessionStorageState(true))
        vm.reduceClientEvent(ClientEvent.SessionEnded)
        assertFalse(vm.state.value.storagePaused)
    }

    @Test
    fun fallbackModelIsAnAnswerReceiptAndNeverChangesThePicker() {
        val vm = newVm()
        val picked = vm.state.value.model
        vm.reduce(ReplyEvent.Thinking)
        vm.reduce(checkNotNull(clientEventToReply(ClientEvent.QueryModelChange("served-model"))))
        vm.reduce(ReplyEvent.Delta("a"))
        vm.reduce(ReplyEvent.Delta("b"))
        assertEquals("served-model", vm.state.value.streamingMessage?.servedModel)
        vm.reduce(ReplyEvent.MessageComplete(Message(role = Role.Ai, text = "ab")))
        vm.reduce(ReplyEvent.End)
        assertEquals("served-model", vm.state.value.messages.last().servedModel)
        assertEquals(picked, vm.state.value.model)
        vm.reduce(ReplyEvent.Thinking)
        vm.reduce(ReplyEvent.Delta("next"))
        assertNull(vm.state.value.streamingMessage?.servedModel)
    }

    @Test
    fun promptSuggestionPreservesWireUtf16ForEditableDraft() {
        val vm = newVm()
        val suggestion = "继续检查 \uD83D\uDD0Dx\uD800".toClientTextDto()

        vm.reduceClientEvent(ClientEvent.PromptSuggestion(suggestion, "suggestion-1", "new"))

        val retained = vm.state.value.promptSuggestion
        assertEquals(suggestion.codeUnits, retained?.codeUnits)
        assertEquals(suggestion.displayText(), retained?.displayText())
        assertEquals(suggestion.sourceText(), retained?.sourceText())
    }

    @Test
    fun retractAssistantMessage_usesIdentityAndPreservesAnotherResponse() {
        val vm = newVm()
        vm.reduce(ReplyEvent.ReasoningDelta("failed reasoning"))
        vm.reduce(ReplyEvent.Delta("failed"))
        vm.reduce(ReplyEvent.MessageIdentity("failed-id"))
        vm.reduce(ReplyEvent.MessageComplete(Message(role = Role.Ai, text = "failed")))
        vm.reduce(ReplyEvent.ReasoningDelta("retained reasoning"))
        vm.reduce(ReplyEvent.Delta("retained"))
        vm.reduce(ReplyEvent.MessageIdentity("retained-id"))
        vm.reduce(ReplyEvent.MessageComplete(Message(role = Role.Ai, text = "retained")))
        vm.reduce(ReplyEvent.MessageRetracted("unknown"))
        assertEquals(listOf("failed", "retained"), vm.state.value.messages.map { it.text })
        vm.reduce(ReplyEvent.MessageRetracted("failed-id"))
        assertEquals(listOf("retained"), vm.state.value.messages.map { it.text })
        assertEquals("retained reasoning", vm.state.value.agentRun?.reasoning)
        vm.reduce(ReplyEvent.MessageRetracted("failed-id"))
        assertEquals(listOf("retained"), vm.state.value.messages.map { it.text })
    }

    @Test
    fun compactSlashUsesDedicatedCommandAndCliProgressThenSettles() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)

        vm.send("/compact")
        runCurrent()

        assertEquals(1, source.commands.count { it is ClientCommand.ForceCompact })
        assertEquals(listOf("/compact"), source.commands.filterIsInstance<ClientCommand.RecordPromptSuggestionSubmission>().map { it.text })
        assertEquals("/compact", vm.state.value.messages.single().text)
        assertEquals(CompactionProgressStatus.Running, vm.state.value.compaction?.status)
        assertNull(vm.state.value.compaction?.startedAtMillis)
        vm.reduceClientEvent(ClientEvent.CompactionStatus("summarizing", null))
        val summaryStart = vm.state.value.compaction?.startedAtMillis
        assertNotNull(summaryStart)
        vm.reduceClientEvent(ClientEvent.CompactionStatus("summarizing", null))
        vm.reduceClientEvent(ClientEvent.CompactionStatus("restoring", null))
        assertEquals(summaryStart, vm.state.value.compaction?.startedAtMillis)
        assertTrue(vm.state.value.requiresBackgroundExecution)
        assertEquals(10, compactProgressPercent("summarizing", 0))
        assertEquals(13, compactProgressPercent("summarizing", 4_000))
        assertEquals(57, compactProgressPercent("summarizing", 90_000))
        assertEquals(84, compactProgressPercent("summarizing", 10_000_000))
        assertFalse(vm.admitComposerSend("must not overlap compaction", hasImages = true))
        var notAdmitted = 0
        vm.send("must not overlap compaction", images = listOf(ImageRefDto("image/png", "AQID")),
            onNotAdmitted = { notAdmitted++ })
        assertEquals(1, notAdmitted)
        assertEquals(1, vm.state.value.messages.size)

        vm.reduceClientEvent(
            ClientEvent.CompactionCompleted(
                20u,
                7u,
                4096u,
                ClientTextDto(codeUnits = "kept context".map { it.code.toUShort() }),
            ),
        )
        val completed = vm.state.value.compaction
        assertEquals(CompactionProgressStatus.Completed, completed?.status)
        assertEquals(20, completed?.messagesBefore)
        assertEquals(7, completed?.messagesAfter)
        assertEquals(4096L, completed?.bytesSaved)
        assertFalse(vm.state.value.requiresBackgroundExecution)
    }

    @Test
    fun leadingBangInitialPromptUsesBashAndPreservesCommandBody() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)

        vm.send("!  printf !!  ")
        runCurrent()

        assertEquals(listOf(PromptModeDto.BASH), source.submittedPromptModes)
        assertEquals("  printf !!  ", source.submitted.single())
        assertEquals("!  printf !!", vm.state.value.messages.last().text)
    }

    @Test
    fun leadingBangQueuedPromptKeepsItsOwnBashModeAndCommandBody() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)

        vm.send("first")
        runCurrent()
        vm.send("!  printf !!  ")
        runCurrent()

        assertEquals(listOf(null), source.submittedPromptModes)
        val queued = source.commands.filterIsInstance<ClientCommand.SendPrompt>().last()
        assertEquals("  printf !!  ", queued.text.displayText())
        assertEquals(PromptModeDto.BASH, queued.promptMode)
        assertEquals("!  printf !!", vm.state.value.messages.last().text)
    }

    @Test
    fun slashCommandOutput_isDisplayedAndSettlesItsTurn() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        vm.send("/help")
        runCurrent()

        val slashTurnId = source.slashRequests.single().second
        assertTrue(source.submitted.isEmpty())
        assertTrue(source.commands.none { it is ClientCommand.SendPrompt })
        assertTrue(source.commands.none { it is ClientCommand.RecordPromptSuggestionSubmission })
        vm.reduce(ReplyEvent.CommandOutput("Available commands", isError = false, turnId = slashTurnId.toULong()))

        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals("/help", vm.state.value.commandResult?.command)
        assertEquals("Available commands", vm.state.value.commandResult?.text)
        assertFalse(vm.state.value.streaming)
        assertNull(vm.state.value.error)
        assertNull(vm.state.value.agentRun)
    }

    @Test
    fun utilityTransportErrorsRemainOutsideHistoryAndTaskCommandsRemainInline() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        vm.send("/recap")
        runCurrent()
        vm.reduce(ReplyEvent.Error("offline"))
        vm.reduce(ReplyEvent.End)
        assertNull(vm.state.value.agentRun)
        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals("offline", vm.state.value.commandResult?.text)
        assertEquals(true, vm.state.value.commandResult?.isError)
        assertFalse(vm.state.value.streaming)
        vm.dismissCommandResult()
        assertNull(vm.state.value.commandResult)

        vm.send("/fusion compare approaches")
        runCurrent()
        if (!com.lingxi.code.BuildConfig.FUSION_AVAILABLE) {
            assertFalse(vm.admitComposerSend("/FUSION setup", false))
            assertEquals(1, source.slashRequests.size)
            assertTrue(source.submitted.isEmpty())
            assertTrue(vm.state.value.messages.isEmpty())
            return@runTest
        }
        val turn = source.slashRequests.last().second
        vm.reduce(ReplyEvent.CommandOutput("Fusion started", false, turn.toULong()))
        assertEquals(listOf("/fusion compare approaches", "Fusion started"), vm.state.value.messages.map { it.text })
        assertNull(vm.state.value.commandResult)
    }

    @Test
    fun slashRequestIsEchoedOnlyOnceWhenEngineStartsATask() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        vm.send("/review source")
        runCurrent()
        assertTrue(vm.state.value.messages.isEmpty())
        val turn = source.slashRequests.single().second
        vm.reduceClientEvent(ClientEvent.TurnStarted(turn.toULong()))
        vm.reduceClientEvent(ClientEvent.TurnStarted(turn.toULong()))
        assertEquals(listOf("/review source"), vm.state.value.messages.map { it.text })
        assertNull(vm.state.value.commandResult)
    }

    @Test
    fun slashCommandWithImageKeepsTheCommandAndAttachmentOnTheSlashPath() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        val image = ImageRefDto(mediaType = "image/png", base64 = "cG5nLWltYWdl")

        vm.send("/inspect", listOf(image))
        runCurrent()

        assertEquals(1, source.slashRequests.size)
        assertEquals(listOf(image), source.slashImageRequests.single())
        assertTrue(source.submitted.isEmpty())
        assertTrue(source.commands.none { it is ClientCommand.SendPrompt })
    }

    @Test
    fun slashCommandFailure_displaysItsResultAndErrorState() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        val raw = "\uFEFF/unknown arg \uD800  "
        vm.send(raw)
        runCurrent()

        val (rawUnits, slashTurnId) = source.slashRequests.single()
        assertTrue(isSlashCommandLine(raw))
        assertFalse(isSlashCommandLine("ordinary prompt /unknown"))
        assertFalse(isSlashCommandLine("\u001C/unknown"))
        assertEquals(raw.toClientTextDto().codeUnits, rawUnits)
        assertTrue(source.submitted.isEmpty())
        assertTrue(source.commands.none { it is ClientCommand.SendPrompt })
        vm.reduce(ReplyEvent.CommandOutput("stale result", isError = true, turnId = (slashTurnId + 1).toULong()))
        assertTrue(vm.state.value.streaming)
        vm.reduce(ReplyEvent.CommandOutput("Unknown command", isError = true, turnId = slashTurnId.toULong()))

        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals("Unknown command", vm.state.value.commandResult?.text)
        assertEquals(raw, vm.state.value.commandResult?.command)
        assertEquals(true, vm.state.value.commandResult?.isError)
        assertNull(vm.state.value.error)
        assertFalse(vm.state.value.streaming)
    }

    @Test
    fun runSlashCommandClientCommand_preservesUtf16ImagesAndTurnIdentity() {
        val raw = "/custom arg \uD800".toClientTextDto()
        val images = listOf(ImageRefDto("image/png", "AQID"), ImageRefDto("image/jpeg", "BAUG"))
        val command = runSlashCommandClientCommand(raw, images, 73L)

        assertEquals(raw.codeUnits, command.raw.codeUnits)
        assertEquals(images, command.images)
        assertEquals(73uL, command.turnId)
    }

    @Test
    fun compactCommandFailureSettlesTheVisibleProgress() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        vm.send("/compact")
        runCurrent()

        vm.reduceClientEvent(ClientEvent.Error(
            kind = com.lingxi.code.bindings.client.ErrorKindDto.INTERNAL,
            message = "force_compact failed: handle action failed: rate limited".toClientTextDto(),
        ))

        assertEquals(CompactionProgressStatus.Failed, vm.state.value.compaction?.status)
        assertEquals("rate limited", vm.state.value.compaction?.detail)
    }

    @Test
    fun activeTurnHoldsBackgroundExecutionUntilTerminalEvent() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(
            source = RecordingSource(),
            backgroundExecution = execution,
        )

        vm.send("keep running")
        runCurrent()
        assertEquals(listOf(true), execution.activeStates)

        vm.reduce(ReplyEvent.End)
        runCurrent()
        assertEquals(listOf(true, false), execution.activeStates)
    }

    // --- notification wiring ------------------------------------------------
    // These assert CALL COUNTS on the notifier, not state fields: the whole
    // class of defect here is "computed but never wired", which renders and
    // reduces perfectly while notifying nobody.

    @Test
    fun aFinishedBackgroundTaskIsHandedToTheNotifierWithItsLabel() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(source = RecordingSource(), backgroundExecution = execution)
        vm.applyActivatedSession(
            ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code),
        )
        runCurrent()

        vm.reduceClientEvent(
            ClientEvent.TaskRow(
                TaskRowDto("task-1", "agent", TaskStatusDto.RUNNING, "Reindex the docs".toClientTextDto(), null, null),
            ),
        )
        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.COMPLETED, null, null))
        runCurrent()

        assertEquals(
            listOf(Triple("task-1", "Reindex the docs", false)),
            execution.finishedTasks,
        )
    }

    @Test
    fun anUnfinishedBackgroundTaskIsNotHandedToTheNotifier() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(source = RecordingSource(), backgroundExecution = execution)
        vm.applyActivatedSession(
            ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code),
        )
        runCurrent()

        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.RUNNING, null, null))
        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.PAUSED, null, null))
        runCurrent()

        assertEquals(emptyList<Triple<String, String?, Boolean>>(), execution.finishedTasks)
    }

    @Test
    fun aFailedBackgroundTaskFallsBackToItsIdWhenNoRowNamedIt() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(source = RecordingSource(), backgroundExecution = execution)
        vm.applyActivatedSession(
            ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code),
        )
        runCurrent()

        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-9", TaskStatusDto.FAILED, null, "boom"))
        runCurrent()

        assertEquals(listOf(Triple("task-9", null, true)), execution.finishedTasks)
    }

    @Test
    fun backgroundTaskKeepsExecutionLeaseAfterTurnEnds() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(
            source = RecordingSource(),
            backgroundExecution = execution,
        )

        vm.send("start an asynchronous task")
        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.RUNNING, null, null))
        vm.reduce(ReplyEvent.End)
        runCurrent()

        assertEquals(listOf(true), execution.activeStates)

        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.COMPLETED, null, null))
        runCurrent()
        assertEquals(listOf(true, false), execution.activeStates)
    }

    @Test
    fun durableAttachReplaysHistoryThenRendersLiveEventsOnce() = runTest(dispatcher) {
        val source = DurableAttachSource()
        val vm = ChatViewModel(source)
        source.active.value = ActivatedSession(
            "session-a",
            listOf(Message(Role.User, "prior"), Message(Role.Ai, "prior answer")),
            SessionActivationKind.Resumed,
            com.lingxi.code.model.SessionMode.Code,
        )
        runCurrent()
        val running = TurnRecoverySnapshotDto(
            sessionId = "session-a",
            turnId = 88u,
            state = TurnRecoveryStateDto.RUNNING,
            firstSequence = 1u,
            lastSequence = 2u,
            safeToResume = true,
            reason = null,
        )

        vm.reduceClientEvent(ClientEvent.TurnRecoveryState(running))
        vm.reduceClientEvent(
            ClientEvent.TurnEventReplay(
                sessionId = "session-a",
                turnId = 88u,
                sequence = 1u,
                eventJson = """{"type":"text_delta","text":"history \ud83d"}""",
            ),
        )
        vm.reduceClientEvent(ClientEvent.TurnEventReplay(
            sessionId = "session-a", turnId = 88u, sequence = 2u,
            eventJson = """{"type":"text_delta","text":"\ude00"}""",
        ))
        // ResumeTurn emits its own state and closes the attach replay window.
        vm.reduceClientEvent(ClientEvent.TurnRecoveryState(running))
        vm.reduceClientEvent(ClientEvent.TextDelta("live".toClientTextDto()))
        vm.reduceClientEvent(
            ClientEvent.TurnEventReplay(
                sessionId = "session-a",
                turnId = 88u,
                sequence = 3u,
                eventJson = """{"type":"text_delta","text":"live"}""",
            ),
        )

        assertEquals(listOf(0L), source.attachRequests)
        assertEquals("history 😀live", vm.state.value.streamingMessage?.text)
    }

    @Test
    fun coldResumeUsesTerminalTranscriptInsteadOfProjectingCheckpointReplay() =
        runTest(dispatcher) {
            val source = DurableAttachSource()
            val restored = listOf(
                Message(Role.User, "question"),
                Message(Role.Ai, "authoritative assistant result"),
            )
            val vm = ChatViewModel(source)
            source.active.value = ActivatedSession(
                sessionId = "session-a",
                transcript = restored,
                kind = SessionActivationKind.Resumed,
                mode = com.lingxi.code.model.SessionMode.Code,
            )
            runCurrent()

            val terminal = TurnRecoverySnapshotDto(
                sessionId = "session-a",
                turnId = 88u,
                state = TurnRecoveryStateDto.COMPLETED,
                firstSequence = 1u,
                lastSequence = 3u,
                safeToResume = false,
                reason = null,
            )
            vm.reduceClientEvent(ClientEvent.TurnRecoveryState(terminal))
            // These are the retained terminal checkpoints that can race past
            // the source-side replay gate after a process restart.  Neither
            // assistant prose nor a tool payload may be projected again.
            vm.reduceClientEvent(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 1u,
                    eventJson = """{"type":"text_delta","text":"duplicate assistant"}""",
                ),
            )
            vm.reduceClientEvent(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 2u,
                    eventJson = """{"type":"tool_use_started","id":"tool-1","tool":"Read","input_json":"{}"}""",
                ),
            )
            vm.reduceClientEvent(
                ClientEvent.TurnEventReplay(
                    sessionId = "session-a",
                    turnId = 88u,
                    sequence = 3u,
                    eventJson = """{"type":"tool_use_result","id":"tool-1","tool":"Read","result_json":"{}","is_error":false}""",
                ),
            )
            vm.reduceClientEvent(ClientEvent.TurnRecoveryState(terminal))

            assertEquals(restored, vm.state.value.messages)
            assertNull(vm.state.value.streamingMessage)
            assertFalse(vm.state.value.streaming)
            assertNull(vm.state.value.agentRun)
            assertEquals(0L, vm.durableReplayCursorForTesting())
        }

    @Test
    fun durableReplayCursorAdvancesWithinOneViewModelButResetsForANewOwner() = runTest(dispatcher) {
        val source = DurableAttachSource()
        val vm = ChatViewModel(source)
        source.active.value = ActivatedSession(
            "session-a",
            emptyList(),
            SessionActivationKind.Resumed,
            com.lingxi.code.model.SessionMode.Code,
        )
        runCurrent()
        val running = TurnRecoverySnapshotDto(
            sessionId = "session-a",
            turnId = 88u,
            state = TurnRecoveryStateDto.RUNNING,
            firstSequence = 1u,
            lastSequence = 1u,
            safeToResume = true,
            reason = null,
        )

        vm.reduceClientEvent(ClientEvent.TurnRecoveryState(running))
        vm.reduceClientEvent(
            ClientEvent.TurnEventReplay(
                sessionId = "session-a",
                turnId = 88u,
                sequence = 1u,
                eventJson = """{"type":"text_delta","text":"history"}""",
            ),
        )
        vm.reduceClientEvent(ClientEvent.TurnRecoveryState(running))
        vm.reduceClientEvent(ClientEvent.TextDelta("live".toClientTextDto()))
        vm.reduceClientEvent(
            ClientEvent.TurnEventReplay(
                sessionId = "session-a",
                turnId = 88u,
                sequence = 2u,
                eventJson = """{"type":"text_delta","text":"live"}""",
            ),
        )
        val replacementVm = ChatViewModel(source)
        runCurrent()

        assertEquals(2L, vm.durableReplayCursorForTesting())
        assertEquals(0L, replacementVm.durableReplayCursorForTesting())
        assertEquals(listOf(0L, 0L), source.attachRequests)
        assertEquals("historylive", vm.state.value.streamingMessage?.text)
        assertNull(replacementVm.state.value.streamingMessage)
    }

    @Test
    fun notificationStopCancelsAReattachedTurnWithoutALocalCollector() = runTest(dispatcher) {
        val source = object : ConversationSource {
            val active = MutableStateFlow<ActivatedSession?>(null)
            val cancelled = mutableListOf<Long?>()
            override val activeSessionState = active.asStateFlow()
            override fun submit(text: String): Flow<ReplyEvent> = emptyFlow()
            override suspend fun cancel(turnId: Long?) {
                cancelled += turnId
            }
        }
        val vm = ChatViewModel(source)
        source.active.value = ActivatedSession(
            "session-a",
            emptyList(),
            SessionActivationKind.Resumed,
            com.lingxi.code.model.SessionMode.Code,
        )
        runCurrent()
        vm.reduceClientEvent(
            ClientEvent.TurnRecoveryState(
                TurnRecoverySnapshotDto(
                    sessionId = "session-a",
                    turnId = 91u,
                    state = TurnRecoveryStateDto.RUNNING,
                    firstSequence = 0u,
                    lastSequence = 0u,
                    safeToResume = true,
                    reason = null,
                ),
            ),
        )

        vm.cancelFromSystem(91L)
        runCurrent()

        assertEquals(listOf(91L), source.cancelled)
        assertFalse(vm.state.value.streaming)
    }

    @Test
    fun inactiveWaitingCheckpointBlocksNewTurnsAndSessionsUntilCorrelatedDiscardTerminal() =
        runTest(dispatcher) {
            val source = DurableAttachSource()
            val vm = ChatViewModel(source)
            source.active.value = ActivatedSession(
                "session-a",
                emptyList(),
                SessionActivationKind.Resumed,
                com.lingxi.code.model.SessionMode.Code,
            )
            runCurrent()

            val waiting = TurnRecoverySnapshotDto(
                sessionId = "session-a",
                turnId = 92u,
                state = TurnRecoveryStateDto.WAITING_FOR_USER,
                firstSequence = 0u,
                lastSequence = 0u,
                safeToResume = false,
                reason = "waiting_for_user",
            )
            vm.reduceClientEvent(ClientEvent.TurnRecoveryState(waiting))
            assertTrue(vm.state.value.durableRecoveryBlocked)
            assertFalse(vm.state.value.streaming)

            // The checkpoint has no local executor. Prompt/session transitions
            // must not replace its durable identity before a correlated discard.
            assertFalse(vm.admitComposerSend("must remain parked", hasImages = true))
            vm.send("must remain parked")
            vm.openSession(SessionRef("session-b", "B"))
            vm.newChat()
            assertTrue(source.submitted.isEmpty())
            assertEquals("session-a", vm.state.value.session.id)

            // The foreground composer routes its Stop/Discard affordance through
            // the existing cancel callback; it must reach the correlated discard
            // path even though this is not active streaming work.
            vm.cancel()
            runCurrent()
            assertEquals(listOf(92L), source.discarded)
            vm.send("still parked until terminal")
            assertTrue(source.submitted.isEmpty())

            vm.reduceClientEvent(
                ClientEvent.TurnRecoveryState(
                    waiting.copy(state = TurnRecoveryStateDto.CANCELLED),
                ),
            )
            vm.send("after discard")
            runCurrent()
            assertEquals(listOf("after discard"), source.submitted)
        }

    @Test
    fun liveWaitingExecutorKeepsPromptAndSessionTransitionsGatedUntilNormalStop() =
        runTest(dispatcher) {
            val source = RecordingSource()
            val execution = RecordingBackgroundExecution()
            val vm = ChatViewModel(source, backgroundExecution = execution)
            vm.applyActivatedSession(
                ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code),
            )
            vm.send("first prompt")
            runCurrent()
            val liveTurnId = source.submittedTurnId ?: error("send did not reach source")

            vm.reduceClientEvent(
                ClientEvent.TurnRecoveryState(
                    TurnRecoverySnapshotDto(
                        sessionId = "session-a",
                        turnId = liveTurnId.toULong(),
                        state = TurnRecoveryStateDto.WAITING_FOR_USER,
                        firstSequence = 0u,
                        lastSequence = 0u,
                        safeToResume = false,
                        reason = "waiting_for_user",
                    ),
                ),
            )

            assertFalse(vm.state.value.streaming)
            assertTrue(vm.state.value.liveTurnWaitingForUser)
            assertTrue(vm.state.value.isStreaming) // Composer keeps ordinary Stop visible.
            assertTrue(vm.state.value.requiresBackgroundExecution)

            vm.send("must remain gated")
            vm.openSession(SessionRef("session-b", "B"))
            vm.newChat()
            assertEquals(listOf("first prompt"), source.submitted)
            assertEquals("session-a", vm.state.value.session.id)

            // Live WaitingForUser owns a local collector, so Stop sends the
            // ordinary Cancel(turn id), not the recovered Discard path.
            vm.cancel()
            runCurrent()
            assertEquals(listOf(liveTurnId), source.cancelledTurnIds)
            assertFalse(vm.state.value.liveTurnWaitingForUser)
            assertFalse(vm.state.value.requiresBackgroundExecution)
            assertEquals(listOf(true, false), execution.activeStates)
        }

    @Test
    fun inactiveRecoverySettlesOnlyCorrelatedRunAndShellLease() = runTest(dispatcher) {
        val source = DurableAttachSource()
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(source, backgroundExecution = execution)
        vm.applyActivatedSession(
            ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code),
        )
        vm.reduceClientEvent(
            ClientEvent.TaskRow(
                TaskRowDto("agent-1", "local_agent", TaskStatusDto.RUNNING, "review".toClientTextDto(), null, null),
            ),
        )
        val waiting = TurnRecoverySnapshotDto(
            sessionId = "session-a",
            turnId = 93u,
            state = TurnRecoveryStateDto.WAITING_FOR_USER,
            firstSequence = 0u,
            lastSequence = 1u,
            safeToResume = false,
            reason = "waiting_for_user",
        )
        vm.reduceClientEvent(ClientEvent.TurnRecoveryState(waiting))
        vm.reduceClientEvent(
            ClientEvent.TurnEventReplay(
                sessionId = "session-a",
                turnId = 93u,
                sequence = 1u,
                eventJson = """{"type":"tool_use_started","id":"shell-1","tool":"shell","input_json":"{\"command\":\"npm test\"}"}""",
            ),
        )
        assertTrue(vm.state.value.requiresBackgroundExecution)

        // ResumeTurn's state closes the retained replay window. It must settle
        // the recovered main run/tool, but keep an unrelated agent lease.
        vm.reduceClientEvent(ClientEvent.TurnRecoveryState(waiting))

        assertTrue(vm.state.value.durableRecoveryBlocked)
        assertFalse(vm.state.value.agentRun?.active == true)
        assertTrue(vm.state.value.agentRun?.tools.orEmpty().all { it.status != AgentToolStatus.Running })
        assertTrue(vm.state.value.activeBackgroundTaskIds.contains("agent-1"))
        assertTrue(vm.state.value.requiresBackgroundExecution)
        // The remaining lease is the unrelated agent task, not the parked
        // recovered turn's unmatched tool/run state.
        vm.reduceClientEvent(
            ClientEvent.TaskStatusChanged("agent-1", TaskStatusDto.PAUSED, null, null),
        )
        runCurrent()
        assertFalse(vm.state.value.requiresBackgroundExecution)
        assertEquals(listOf(true, false), execution.activeStates)
    }

    @Test
    fun failedColdResumeKeepsPausedCheckpointIdentityAndGatesNewWork() = runTest(dispatcher) {
        val source = FailingDurableAttachSource()
        val vm = ChatViewModel(source)
        runCurrent()
        source.active.value = ActivatedSession(
            "session-a",
            emptyList(),
            SessionActivationKind.Resumed,
            com.lingxi.code.model.SessionMode.Code,
        )
        runCurrent()

        assertTrue(vm.state.value.durableRecoveryBlocked)
        assertFalse(vm.state.value.streaming)
        assertTrue(vm.state.value.error?.message?.contains("resume failed") == true)

        vm.send("must remain gated")
        vm.openSession(SessionRef("session-b", "B"))
        vm.newChat()
        assertTrue(source.sessionOperations.isEmpty())
        assertTrue(source.discarded.isEmpty())

        // The failed ResumeTurn did not lose its correlated durable id; the
        // only available foreground action is still Discard(94).
        vm.cancel()
        runCurrent()
        assertEquals(listOf(94L), source.discarded)
        assertEquals("session-a", vm.state.value.session.id)

        // A matching terminal clears the durable identity even though the
        // failed Resume left no render token. The next ordinary send is now
        // allowed and cannot overwrite the still-blocked checkpoint.
        vm.reduceClientEvent(
            ClientEvent.TurnRecoveryState(
                TurnRecoverySnapshotDto(
                    sessionId = "session-a",
                    turnId = 94u,
                    state = TurnRecoveryStateDto.CANCELLED,
                    firstSequence = 0u,
                    lastSequence = 1u,
                    safeToResume = false,
                    reason = null,
                ),
            ),
        )
        assertFalse(vm.state.value.durableRecoveryBlocked)
        vm.send("after discard")
        runCurrent()
        assertEquals(listOf("after discard"), source.submitted)
    }

    @Test
    fun latePausedAfterCancelledDoesNotReopenItsOwnerButOtherTurnsStillPause() = runTest(dispatcher) {
        val session = "12345678-1234-1234-1234-123456789abc"
        val source = GuardedRecoverySource()
        val otherSource = GuardedRecoverySource()
        val vm = ChatViewModel(source)
        val otherVm = ChatViewModel(otherSource)
        val activation = ActivatedSession(session, emptyList(), SessionActivationKind.Resumed,
            com.lingxi.code.model.SessionMode.Code)
        source.active.value = activation
        otherSource.active.value = activation
        runCurrent()

        val paused = TurnRecoverySnapshotDto(
            sessionId = session, turnId = 94u, state = TurnRecoveryStateDto.PAUSED_RECOVERABLE,
            firstSequence = 0u, lastSequence = 0u, safeToResume = true, reason = "paused",
        )
        assertTrue(source.publish(ClientEvent.TurnRecoveryState(paused)))
        runCurrent()
        assertTrue(vm.state.value.durableRecoveryBlocked)
        assertTrue(source.publish(ClientEvent.TurnRecoveryState(paused.copy(
            state = TurnRecoveryStateDto.CANCELLED, safeToResume = false,
        ))))
        runCurrent()
        assertFalse(vm.state.value.durableRecoveryBlocked)
        assertNull(vm.state.value.statusLine)
        val settled = vm.state.value

        // The delayed native notification uses the SDK's alternate UUID spelling.
        assertFalse(source.publish(ClientEvent.TurnRecoveryState(paused.copy(sessionId = session.uppercase()))))
        runCurrent()
        assertEquals(settled, vm.state.value)

        assertTrue(source.publish(ClientEvent.TurnRecoveryState(paused.copy(turnId = 95u))))
        assertTrue(otherSource.publish(ClientEvent.TurnRecoveryState(paused)))
        runCurrent()
        assertTrue("a different turn can still be paused", vm.state.value.durableRecoveryBlocked)
        assertTrue("another source has its own lifecycle", otherVm.state.value.durableRecoveryBlocked)
    }

    @Test
    fun failedColdResumeMatchingCompletedOrFailedClearsRecoveryGate() = runTest(dispatcher) {
        for (terminalState in listOf(
            TurnRecoveryStateDto.COMPLETED,
            TurnRecoveryStateDto.FAILED,
        )) {
            val source = FailingDurableAttachSource()
            val vm = ChatViewModel(source)
            runCurrent()
            source.active.value = ActivatedSession(
                "session-a",
                emptyList(),
                SessionActivationKind.Resumed,
                com.lingxi.code.model.SessionMode.Code,
            )
            runCurrent()
            assertTrue(vm.state.value.durableRecoveryBlocked)

            vm.cancel()
            runCurrent()
            vm.reduceClientEvent(
                ClientEvent.TurnRecoveryState(
                    TurnRecoverySnapshotDto(
                        sessionId = "session-a",
                        turnId = 94u,
                        state = terminalState,
                        firstSequence = 0u,
                        lastSequence = 1u,
                        safeToResume = false,
                        reason = "terminal",
                    ),
                ),
            )

            assertFalse("$terminalState must release durable recovery", vm.state.value.durableRecoveryBlocked)
            vm.send("after $terminalState")
            runCurrent()
            assertEquals(listOf("after $terminalState"), source.submitted)
        }
    }

    @Test
    fun pausedTaskStaysVisibleButReleasesBackgroundExecutionLease() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(
            source = RecordingSource(),
            backgroundExecution = execution,
        )

        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.RUNNING, null, null))
        runCurrent()
        assertEquals(listOf(true), execution.activeStates)

        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.PAUSED, null, null))
        runCurrent()

        assertFalse(vm.state.value.activeBackgroundTaskIds.contains("task-1"))
        assertEquals("后台任务 task-1 已暂停", vm.state.value.statusLine)
        assertEquals(listOf(true, false), execution.activeStates)
    }

    @Test
    fun taskStatusFromAnotherSessionIsIgnoredWithoutLeakingIntoVisibleStatus() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(
            source = RecordingSource(),
            backgroundExecution = execution,
        )
        vm.applyActivatedSession(
            ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code),
        )

        vm.reduceClientEvent(
            ClientEvent.TaskStatusChanged(
                taskId = "task-b",
                status = TaskStatusDto.RUNNING,
                originSessionId = "session-b",
                error = null,
            ),
        )
        runCurrent()

        assertNull(vm.state.value.statusLine)
        assertFalse(vm.state.value.activeBackgroundTaskIds.contains("task-b"))
        assertEquals(emptyList<Boolean>(), execution.activeStates)

        vm.reduceClientEvent(
            ClientEvent.TaskStatusChanged(
                taskId = "task-a",
                status = TaskStatusDto.RUNNING,
                originSessionId = "session-a",
                error = null,
            ),
        )
        assertEquals("后台任务 task-a 运行中", vm.state.value.statusLine)
    }

    @Test
    fun backgroundTaskLeaseIsReleasedWhenSwitchingSessions() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val source = EmittingSource()
        val vm = ChatViewModel(
            source = source,
            backgroundExecution = execution,
        )

        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.RUNNING, null, null))
        runCurrent()
        assertEquals(listOf(true), execution.activeStates)

        vm.openSession(SessionRef(id = "B", title = "B"))
        runCurrent()
        assertFalse(vm.state.value.activeBackgroundTaskIds.contains("task-1"))
        assertEquals(
            "session-scoped work must release its lease on a conversation switch",
            listOf(true, false),
            execution.activeStates,
        )

        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("task-1", TaskStatusDto.COMPLETED, null, null))
        runCurrent()
        assertEquals(listOf(true, false), execution.activeStates)
    }

    @Test
    fun taskRowBootstrapKeepsExecutionLeaseUntilTerminalRow() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(
            source = RecordingSource(),
            backgroundExecution = execution,
        )

        vm.reduceClientEvent(
            ClientEvent.TaskRow(
                TaskRowDto("task-1", "shell", TaskStatusDto.RUNNING, "npm test".toClientTextDto(), null, null),
            ),
        )
        runCurrent()
        assertEquals(listOf(true), execution.activeStates)

        vm.reduceClientEvent(
            ClientEvent.TaskRow(
                TaskRowDto("task-1", "shell", TaskStatusDto.COMPLETED, "npm test".toClientTextDto(), null, null),
            ),
        )
        runCurrent()
        assertEquals(listOf(true, false), execution.activeStates)
    }

    @Test
    fun shellAndWorkerKeepExecutionLeaseAfterTurnEnds() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(
            source = RecordingSource(),
            backgroundExecution = execution,
        )

        vm.send("run in parallel")
        vm.reduce(ReplyEvent.Coordinator(activeWorkers = 1, team = "review"))
        vm.reduce(
            ReplyEvent.ShellTool(
                ShellToolUpdate.Started("shell-1", "npm test", null),
            ),
        )
        vm.reduce(ReplyEvent.End)
        runCurrent()
        assertEquals(listOf(true), execution.activeStates)

        vm.reduce(ReplyEvent.Coordinator(activeWorkers = 0, team = "review"))
        vm.reduce(
            ReplyEvent.ShellTool(
                ShellToolUpdate.Finished(
                    taskId = "shell-1",
                    stdout = "ok",
                    stderr = "",
                    exitCode = 0,
                    elapsedMs = 10,
                    status = ShellToolStatus.Completed,
                    truncated = false,
                ),
            ),
        )
        runCurrent()
        assertEquals(listOf(true, false), execution.activeStates)
    }

    @Test
    fun hiddenOwnersShellResultStaysWithItsSourceWhileAnotherOwnerRuns() = runTest(dispatcher) {
        val codeSource = EmittingSource()
        val chatSource = EmittingSource()
        val code = ChatViewModel(codeSource)
        val chat = ChatViewModel(chatSource)
        val codeMode = com.lingxi.code.model.SessionMode.Code
        val chatMode = com.lingxi.code.model.SessionMode.Chat
        code.applyActivatedSession(ActivatedSession("code-session", emptyList(), SessionActivationKind.Resumed, codeMode))
        chat.applyActivatedSession(ActivatedSession("chat-session", emptyList(), SessionActivationKind.Resumed, chatMode))
        val owners = SessionOwnerRegistry<ChatViewModel>()
        assertTrue(owners.register("global", "code-session", codeMode, code))
        assertTrue(owners.register("global", "chat-session", chatMode, chat))

        var selected = checkNotNull(owners.find("global", "code-session", codeMode))
        selected.send("run shell")
        codeSource.stream.emit(checkNotNull(clientEventToReply(ClientEvent.ToolUseStarted(
            id = "code-tool", tool = "Bash", inputJson = """{"command":"printf same"}""", header = currentToolHeaderFixture(),
        ))))
        selected = checkNotNull(owners.find("global", "chat-session", chatMode))
        selected.send("independent chat")
        chatSource.stream.emit(checkNotNull(clientEventToReply(ClientEvent.ToolUseStarted(
            id = "chat-tool", tool = "Bash", inputJson = """{"command":"printf same"}""", header = currentToolHeaderFixture(),
        ))))
        codeSource.stream.emit(checkNotNull(clientEventToReply(ClientEvent.ToolUseResult(
            id = "code-tool", tool = "Bash",
            resultJson = """{"exit_code":0,"stdout":"first\nsecond 🔧","stderr":"warning\n","truncated":false}""",
            isError = false, display = currentToolDisplayFixture(),
        ))))
        codeSource.stream.emit(ReplyEvent.End)
        runCurrent()

        assertSame(chat, selected)
        assertEquals("first\nsecond 🔧", code.state.value.shellTools.single().stdout)
        assertEquals("warning\n", code.state.value.shellTools.single().stderr)
        assertEquals(ShellToolStatus.Completed, code.state.value.shellTools.single().status)
        assertEquals("", chat.state.value.shellTools.single().stdout)
        assertTrue(chat.state.value.streaming)
        assertEquals(0, codeSource.cancelCount)
        assertEquals(0, chatSource.cancelCount)
    }

    @Test
    fun conflictingActivationIsRejectedBeforeItCanReplaceOrControlAnOwner() = runTest(dispatcher) {
        val mode = com.lingxi.code.model.SessionMode.Chat
        val source = RecordingSource()
        val original = ChatViewModel(RecordingSource())
        val contender = ChatViewModel(source)
        val owners = SessionOwnerRegistry<ChatViewModel>()
        assertTrue(owners.register("global", "session-a", mode, original))
        contender.setSessionOwnerAdmission { scope, id, announced ->
            if (owners.register(scope.persistenceKey(), id, announced, contender)) SessionOwnerAdmission.Accepted
            else SessionOwnerAdmission.Conflict
        }

        contender.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, mode))
        assertTrue(contender.sessionOwnerRejected)
        assertEquals("new", contender.state.value.session.id)
        assertFalse(contender.state.value.sessionReady)
        assertNotNull(contender.state.value.error)
        assertSame(original, owners.find("global", "session-a", mode))
        contender.send("must remain a draft")
        contender.cancel()
        assertTrue(source.submitted.isEmpty())
        assertEquals(0, source.cancelCount)

        contender.applyActivatedSession(ActivatedSession("session-b", emptyList(), SessionActivationKind.Started, mode))
        assertFalse(contender.state.value.sessionReady)
        assertNull(owners.find("global", "session-b", mode))
    }

    @Test
    fun realLifecycleWaitsForTransientCatalogPublicationAndThenActivates() = runTest(dispatcher) {
        val id = "19587a33-0725-48db-abca-8a2aed345f6b"
        val mode = com.lingxi.code.model.SessionMode.Chat
        val source = SessionControlSource()
        val vm = ChatViewModel(source)
        val token = checkNotNull(SessionAdmissionGate.beginCatalogWrite(setOf(id)))
        vm.setSessionOwnerAdmission { _, sessionId, _ ->
            if (SessionAdmissionGate.publicationPending(sessionId)) SessionOwnerAdmission.Deferred
            else SessionOwnerAdmission.Accepted
        }
        try {
            vm.send("accepted before lifecycle")
            runCurrent()
            assertTrue(vm.state.value.streaming)
            source.active.value = ActivatedSession(id, emptyList(), SessionActivationKind.Started, mode)
            runCurrent()
            assertFalse(vm.sessionOwnerRejected)
            assertEquals("new", vm.state.value.session.id)
            SessionAdmissionGate.finishCatalogWrite(token)
            runCurrent()
            assertEquals(id, vm.state.value.session.id)
            assertTrue(vm.state.value.sessionReady)
            assertTrue(vm.state.value.streaming)
            assertTrue(vm.state.value.messages.any { it.role == Role.User && it.text == "accepted before lifecycle" })
            assertFalse(vm.sessionOwnerRejected)
        } finally {
            SessionAdmissionGate.finishCatalogWrite(token)
        }
    }

    @Test
    fun retainedActivationRejectsProjectionWithAConflictingFixedMode() = runTest(dispatcher) {
        val vm = ChatViewModel(ConnectingConversationSource(DefaultConversationStrings))
        val session = SessionRef("session-a", "")
        vm.prepareInitialSessionRestore(session, com.lingxi.code.model.ConversationScope.Global)
        val retained = RetainedConversationTranscript(
            sessionId = session.id, turnId = null,
            state = vm.state.value.copy(sessionMode = com.lingxi.code.model.SessionMode.Chat),
            afterSequence = 0L, turnToken = 0L, turnOrigin = ConversationTurnOrigin.Ordinary,
            pendingAssistantIdentity = null, optimisticRowsByToken = emptyMap(),
            assistantTranscriptUuidsByIdentity = emptyMap(), pendingAssistantTranscriptUuids = emptySet(),
            assistantRowsByIdentity = emptyMap(), reasoningBeforeResponse = null,
            assistantReasoningByIdentity = emptyMap(), assistantIdentityTurnToken = 0L,
        )
        vm.applyActivatedSession(ActivatedSession(session.id, emptyList(), SessionActivationKind.Started,
            com.lingxi.code.model.SessionMode.Code, retainedProjection = retained))
        assertTrue(vm.sessionOwnerRejected)
        assertFalse(vm.state.value.sessionReady)
        assertTrue(vm.state.value.messages.isEmpty())
    }

    @Test
    fun workerKeepsExecutionLeaseAfterTurnEndsUntilCoordinatorReportsIdle() =
        runTest(dispatcher) {
            val execution = RecordingBackgroundExecution()
            val vm = ChatViewModel(
                source = RecordingSource(),
                backgroundExecution = execution,
            )

            vm.send("delegate work")
            vm.reduce(ReplyEvent.Coordinator(activeWorkers = 1, team = "review"))
            vm.reduce(ReplyEvent.End)
            runCurrent()
            assertEquals(listOf(true), execution.activeStates)

            // Coordinator transitions are also delivered on the source's
            // out-of-band event feed after the per-turn ReplyEvent flow ended.
            vm.reduceClientEvent(ClientEvent.CoordinatorStatus(activeWorkers = 0u, team = "review"))
            runCurrent()
            assertEquals(listOf(true, false), execution.activeStates)
            assertTrue(vm.state.value.agentRunsByMessageId.values.all { it.activeWorkers == 0 })
        }

    @Test
    fun coordinatorIdleClearsWorkersFromAnEarlierTurn() = runTest(dispatcher) {
        val execution = RecordingBackgroundExecution()
        val vm = ChatViewModel(
            source = RecordingSource(),
            backgroundExecution = execution,
        )

        vm.send("delegate work")
        vm.reduce(ReplyEvent.Coordinator(activeWorkers = 1, team = "review"))
        vm.reduce(ReplyEvent.End)
        vm.send("follow up")
        vm.reduceClientEvent(ClientEvent.CoordinatorStatus(activeWorkers = 0u, team = "review"))
        vm.reduce(ReplyEvent.End)
        runCurrent()

        assertTrue(vm.state.value.agentRunsByMessageId.values.all { it.activeWorkers == 0 })
        assertEquals(listOf(true, false), execution.activeStates)
    }

    // --- delta accumulation ----------------------------------------------

    @Test
    fun firstDelta_opensAssistantMessage_andSetsStreaming() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("Hel"))

        val s = vm.state.value
        assertTrue(s.streaming)
        assertEquals(Role.Ai, s.streamingMessage?.role)
        assertEquals("Hel", s.streamingMessage?.text)
        assertEquals(true, s.streamingMessage?.streamed)
    }

    @Test
    fun subsequentDeltas_appendIntoSameMessage() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("Hel"))
        val unchangedTranscript = vm.state.value.messages
        val streamingId = vm.state.value.streamingMessage?.id
        vm.reduce(ReplyEvent.Delta("lo "))
        vm.reduce(ReplyEvent.Delta("world"))

        val s = vm.state.value
        assertSame(unchangedTranscript, s.messages)
        assertEquals(streamingId, s.streamingMessage?.id)
        assertEquals("Hello world", s.streamingMessage?.text)
        assertTrue(s.streaming)
    }

    @Test
    fun largeTranscript_deltasDoNotCopyCompletedMessages() {
        val history = List(10_000) { index ->
            Message(
                role = if (index % 2 == 0) Role.User else Role.Ai,
                text = "message-$index",
            )
        }
        val vm = ChatViewModel(StubSource(history))

        vm.reduce(ReplyEvent.Delta("a"))
        val transcript = vm.state.value.messages
        val streamingId = vm.state.value.streamingMessage?.id
        repeat(100) { vm.reduce(ReplyEvent.Delta("b")) }

        val state = vm.state.value
        assertSame(history, transcript)
        assertSame(transcript, state.messages)
        assertEquals(streamingId, state.streamingMessage?.id)
        assertEquals(101, state.streamingMessage?.text?.length)
    }

    @Test
    fun completedMessageKeepsStreamingRowIdentity() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("draft"))
        val streamingId = vm.state.value.streamingMessage?.id

        vm.reduce(ReplyEvent.Completed(Message(role = Role.Ai, text = "final")))

        val state = vm.state.value
        assertNull(state.streamingMessage)
        assertEquals(streamingId, state.messages.last().id)
        assertEquals("final", state.messages.last().text)
        assertTrue(state.messages.last().streamed)
        assertTrue((state.messages.last().sentAtMs ?: 0L) > 0)
    }

    @Test
    fun messageCompletePreservesStreamedDisclosureAndRestoredHistoryStaysCompact() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("draft"))
        val streamingId = vm.state.value.streamingMessage?.id
        vm.reduce(ReplyEvent.MessageComplete(Message(role = Role.Ai, text = "final", sentAtMs = 9876L)))
        assertEquals(streamingId, vm.state.value.messages.last().id)
        assertEquals(9876L, vm.state.value.messages.last().sentAtMs)
        assertTrue(vm.state.value.messages.last().streamed)
        assertFalse(Message(role = Role.Ai, text = "restored history").streamed)
    }

    @Test
    fun thinking_setsStreaming_withoutAddingMessage() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Thinking)
        val s = vm.state.value
        assertTrue(s.streaming)
        assertTrue(s.messages.isEmpty())
        assertTrue(s.agentRun!!.reasoningActive)
    }

    @Test
    fun reasoningDelta_accumulatesInTransientRunTrace() {
        val vm = newVm()
        vm.reduce(ReplyEvent.ReasoningDelta("先检查"))
        vm.reduce(ReplyEvent.ReasoningDelta("项目结构"))

        val run = vm.state.value.agentRun!!
        assertEquals("先检查项目结构", run.reasoning)
        assertTrue(run.reasoningActive)
        assertTrue(vm.state.value.messages.isEmpty())
    }

    // --- status line ------------------------------------------------------

    @Test
    fun toolActivity_setsStatusLine() {
        val vm = newVm()
        vm.reduce(ReplyEvent.ToolActivity("调用工具 bash…"))
        assertEquals("调用工具 bash…", vm.state.value.statusLine)
    }

    @Test
    fun correlatedToolActivity_updatesSingleTimelineRow() {
        val vm = newVm()
        vm.reduce(
            ReplyEvent.ToolActivity(
                label = "调用工具 Read…",
                id = "tool-1",
                tool = "Shell",
                status = AgentToolStatus.Running,
                syntheticShellCommand = "/home/lingxi/lingxi/index.html",
            ),
        )
        vm.reduce(
            ReplyEvent.ToolActivity(
                label = "工具 Read 完成",
                id = "tool-1",
                tool = "Read",
                status = AgentToolStatus.Completed,
                elapsedMs = 120,
            ),
        )

        val tools = vm.state.value.agentRun!!.tools
        assertEquals(1, tools.size)
        assertEquals("/home/lingxi/lingxi/index.html", tools.single().syntheticShellCommand)
        assertEquals(AgentToolStatus.Completed, tools.single().status)
        assertEquals(120L, tools.single().elapsedMs)
    }

    @Test
    fun usageMergesOutputOnlyUntilSnapshotOrSuccessfulCompaction() {
        val vm = newVm()
        val seed = AgentRunUsage(100, 2, 50, 4)
        val zero = AgentRunUsage(0, 0, 0, 0)
        vm.reduce(ReplyEvent.Usage(seed))
        vm.reduce(ReplyEvent.Usage(zero))
        assertEquals(seed, vm.state.value.contextUsage)
        vm.reduce(retainedTurnEventToReply("""{"type":"usage_update","input_tokens":0,"output_tokens":9,"cache_read_tokens":0,"cache_creation_tokens":0}""")!!)
        assertEquals(seed.copy(outputTokens = 9), vm.state.value.contextUsage)
        vm.reduce(ReplyEvent.Compaction(10, 2, 100, "summary"))
        assertEquals(null, vm.state.value.contextUsage)
        assertEquals("summary", vm.state.value.compaction?.summary)
        assertEquals(seed.copy(outputTokens = 9), vm.state.value.agentRun?.usage)
        vm.reduce(ReplyEvent.Usage(seed))
        vm.reduce(ReplyEvent.Compaction(10, 2, 100, "summary"))
        assertEquals(seed, vm.state.value.contextUsage)
        vm.reduce(retainedTurnEventToReply("""{"type":"usage_update","is_snapshot":true,"input_tokens":0,"output_tokens":0,"cache_read_tokens":0,"cache_creation_tokens":0}""")!!)
        assertEquals(zero, vm.state.value.contextUsage)
        assertEquals(1, vm.state.value.agentRun?.notices?.size)
        vm.reduce(retainedTurnEventToReply("""{"type":"compaction_status","phase":"preparing"}""")!!)
        vm.reduce(retainedTurnEventToReply("""{"type":"compaction_status","phase":"complete"}""")!!)
        assertEquals(null, vm.state.value.contextUsage)
    }

    @Test
    fun retainedCostPreservesAccountAttribution() {
        val vm = newVm()
        vm.reduce(retainedTurnEventToReply("""{"type":"cost_update","formatted":"$0.05","by_account":[{"attribution":{"provider_id":"provider","account_id":"a","auth_kind":"api_key","identity_generation":3},"model":"test","total_nano_usd":50000000,"input_tokens":100,"output_tokens":9,"cache_read_input_tokens":5,"cache_creation_input_tokens":4,"reasoning_tokens":2,"web_search_requests":0,"request_count":1}]}""")!!)
        val row = vm.state.value.accountUsage.single()
        assertEquals(3uL, row.attribution?.identityGeneration)
        assertEquals(50000000uL, row.totalNanoUsd)
        assertEquals(2uL, row.reasoningTokens)
    }

    @Test
    fun usageRetryAndCost_areVisibleInTimeline() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Usage(AgentRunUsage(100, 20, 50, 0)))
        vm.reduce(ReplyEvent.Retry("rate limited", 2, 5, 1_000))
        vm.reduce(ReplyEvent.Cost("$0.0042"))

        val run = vm.state.value.agentRun!!
        assertEquals(100, run.usage!!.inputTokens)
        assertEquals("$0.0042", run.formattedCost)
        assertEquals(AgentRetryState("rate limited", 2, 5), run.retry)
        assertTrue(run.notices.isEmpty())
    }

    @Test
    fun error_setsPersistentBanner_clearsStreaming_andStatusLine() {
        val vm = newVm()
        vm.reduce(ReplyEvent.ToolActivity("调用工具 bash…"))
        vm.reduce(ReplyEvent.Delta("partial"))
        vm.reduce(ReplyEvent.Error("kaboom"))

        val s = vm.state.value
        assertFalse(s.streaming)
        // Error surfaces in the PERSISTENT banner, not the dim status line.
        assertNull("statusLine cleared on error", s.statusLine)
        assertEquals("kaboom", s.error!!.message)
        assertEquals(AgentRunOutcome.Failed, s.agentRun!!.outcome)
    }

    @Test
    fun trailingEnd_afterError_doesNotRewriteFailureAsSuccess() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Error("kaboom"))
        vm.reduce(ReplyEvent.End)

        assertEquals(AgentRunOutcome.Failed, vm.state.value.agentRun!!.outcome)
    }

    @Test
    fun error_isKindAware_authVsNetworkVsGeneric() {
        val auth = newVm().also { it.reduce(ReplyEvent.Error("HTTP 401 invalid api key")) }
        assertEquals(ChatErrorKind.AUTH, auth.state.value.error!!.kind)

        val net = newVm().also { it.reduce(ReplyEvent.Error("connection timed out")) }
        assertEquals(ChatErrorKind.NETWORK, net.state.value.error!!.kind)

        val generic = newVm().also { it.reduce(ReplyEvent.Error("something odd happened")) }
        assertEquals(ChatErrorKind.GENERIC, generic.state.value.error!!.kind)
    }

    @Test
    fun dismissError_clearsBanner() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Error("kaboom"))
        assertEquals("kaboom", vm.state.value.error!!.message)
        vm.dismissError()
        assertNull(vm.state.value.error)
    }

    // --- terminal ---------------------------------------------------------

    @Test
    fun end_clearsStreaming_keepsTranscript() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("done"))
        vm.reduce(ReplyEvent.End)

        val s = vm.state.value
        assertFalse(s.streaming)
        assertEquals(1, s.messages.size)
        assertEquals("done", s.messages[0].text)
        assertEquals(AgentRunOutcome.Completed, s.agentRun!!.outcome)
    }

    @Test
    fun deltaAfterEnd_opensFreshMessage_notAppendToPrior() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("turn1"))
        vm.reduce(ReplyEvent.End)
        // A new turn's first delta must NOT append into turn 1's message.
        vm.reduce(ReplyEvent.Delta("turn2"))

        val s = vm.state.value
        assertEquals(1, s.messages.size)
        assertEquals("turn1", s.messages[0].text)
        assertEquals("turn2", s.streamingMessage?.text)
    }

    @Test
    fun completed_appendsWholeMessage_clearsStreaming() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Thinking)
        vm.reduce(ReplyEvent.Completed(Message(role = Role.Ai, tag = "思考了 8 秒", text = "已记入。")))

        val s = vm.state.value
        assertFalse(s.streaming)
        assertEquals("已记入。", s.messages.last().text)
        assertEquals("思考了 8 秒", s.messages.last().tag)
    }

    @Test
    fun newChat_clearsStreamingMessage_soNextDeltaOpensFresh() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("old turn"))
        vm.newChat()
        vm.reduce(ReplyEvent.Delta("brand new"))

        val s = vm.state.value
        assertTrue(s.isNew)
        assertTrue(s.messages.isEmpty())
        assertEquals("brand new", s.streamingMessage?.text)
        assertNull("statusLine cleared on newChat", ChatViewModel(StubSource()).state.value.statusLine)
    }

    // --- streaming + pending-message submission ----------------------------

    @Test
    fun send_setsStreaming_andIsStreaming() = runTest(dispatcher) {
        val src = RecordingSource()
        val vm = ChatViewModel(src)
        vm.send("hi")
        assertTrue(vm.state.value.streaming)
        assertTrue(vm.state.value.isStreaming)
        assertEquals(listOf("hi"), src.submitted)
        assertEquals(AgentRunOutcome.Running, vm.state.value.agentRun!!.outcome)
    }

    @Test
    fun send_whileStreaming_submitsPendingMessageWithoutReplacingCollector() = runTest(dispatcher) {
        val src = RecordingSource()
        val vm = ChatViewModel(src)
        vm.send("first")
        vm.send("second")
        runCurrent()

        assertEquals("only the first turn owns a reply collector", listOf("first"), src.submitted)
        assertEquals(listOf("second".map { it.code.toUShort() }), src.pending)
        assertEquals(2, vm.state.value.messages.count { it.role == Role.User })
        assertTrue(vm.state.value.streaming)
    }

    @Test
    fun send_whileStreamingPreservesExactUtf16Units() = runTest(dispatcher) {
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        val prompt = String(charArrayOf('x', 0xD800.toChar(), 0xD83D.toChar(), 0xDE03.toChar()))

        vm.send("first")
        vm.reduce(clientEventToReply(ClientEvent.TextDelta(ClientTextDto(codeUnits = listOf(0xD83D.toUShort()))))!!)
        val row = vm.state.value.streamingMessage!!.id
        vm.send(prompt)
        runCurrent()
        vm.reduce(clientEventToReply(ClientEvent.TextDelta(ClientTextDto(codeUnits = listOf(0xDE00.toUShort()))))!!)

        val command = source.commands.filterIsInstance<ClientCommand.SendPrompt>().single()
        assertEquals(prompt.map { it.code.toUShort() }, command.text.codeUnits)
        assertEquals(prompt.map { it.code.toUShort() }, source.pending.single())
        assertEquals(row, vm.state.value.streamingMessage!!.id)
        assertEquals("😀", vm.state.value.streamingMessage!!.text)
    }

    @Test
    fun liveCoordinatorWorkersOverrideStaleRostersWithoutLosingReportMetadata() {
        val vm = newVm()
        val session = vm.state.value.session.id
        val summary = SessionAgentSummaryDto(reportDelivery = "flagged", agentId = "agent:worker",
            name = "snapshot".toClientTextDto(), agentType = "worker", model = "model", modelProfile = null,
            status = "completed", latestActivity = "report".toClientTextDto(), updatedAtMs = 10uL)
        fun worker(status: String) = vm.reduceClientEvent(ClientEvent.CoordinatorWorker(
            com.lingxi.code.bindings.client.CoordinatorWorkerDto(summary.agentId, "live", "executor", status)))
        worker("working")
        vm.reduceClientEvent(ClientEvent.SessionAgentList(session, listOf(summary)))
        vm.reduceClientEvent(ClientEvent.SessionAgentUpdated(session, summary))
        vm.reduceClientEvent(ClientEvent.SessionAgentList(session, emptyList()))
        val live = vm.state.value.sessionAgents.single()
        assertEquals("running", live.status)
        assertEquals("live", live.name)
        assertEquals("model", live.model)
        assertEquals("flagged", live.reportDelivery)
        worker("failed")
        vm.reduceClientEvent(ClientEvent.SessionAgentList(session, listOf(summary)))
        assertEquals("failed", vm.state.value.sessionAgents.single().status)
        vm.reduceClientEvent(ClientEvent.SessionAgentList(session, emptyList()))
        assertTrue(vm.state.value.sessionAgents.isEmpty())
    }

    @Test
    fun workspaceAttachmentsAreDeduplicatedDisplayPathsAndResetOnSessionSwitch() {
        val vm = newVm()
        fun attach(path: String) = vm.reduceClientEvent(ClientEvent.Attachment(
            com.lingxi.code.bindings.client.AttachmentDto.NestedMemory(path)))
        attach("sub/notes.md")
        attach("sub/notes.md")
        attach("   ")
        attach("other/notes.md")
        assertEquals(listOf("sub/notes.md", "other/notes.md"), vm.state.value.workspaceAttachments.toList())
        vm.applyActivatedSession(ActivatedSession("other", emptyList(), SessionActivationKind.Resumed,
            com.lingxi.code.model.SessionMode.Code))
        assertTrue(vm.state.value.workspaceAttachments.isEmpty())
    }

    @Test
    fun sessionAgentTextProjectsToDisplayOnlyAtTheUiBoundary() {
        val summary = SessionAgentSummaryDto(reportDelivery = "flagged",
            agentId = "agent:worker",
            name = ClientTextDto(codeUnits = listOf('A'.code.toUShort(), 0xD800.toUShort())),
            agentType = "worker",
            model = null,
            modelProfile = null,
            status = "running",
            latestActivity = ClientTextDto(
                codeUnits = listOf('x'.code.toUShort(), 0xD83D.toUShort(), 0xDE03.toUShort()),
            ),
            updatedAtMs = null,
        )

        val ui = summary.toSessionAgentUi()

        assertEquals("A�", ui.name)
        assertEquals("x😃", ui.latestActivity)
        assertEquals("flagged", ui.reportDelivery)
    }

    @Test
    fun send_clearsPriorError() = runTest(dispatcher) {
        val src = RecordingSource()
        val vm = ChatViewModel(src)
        vm.reduce(ReplyEvent.Error("boom"))
        assertEquals("boom", vm.state.value.error!!.message)
        vm.send("retry")
        assertNull("a fresh turn clears the prior error", vm.state.value.error)
    }

    // --- cancel -----------------------------------------------------------

    @Test
    fun cancel_firesSourceCancel_andResetsStreaming() = runTest(dispatcher) {
        val src = RecordingSource()
        val vm = ChatViewModel(src)
        vm.send("hi")
        assertTrue(vm.state.value.streaming)

        vm.cancel()
        assertEquals(1, src.cancelCount)
        assertFalse("streaming reset immediately on cancel", vm.state.value.streaming)
        assertFalse(vm.state.value.isStreaming)
        assertEquals(AgentRunOutcome.Cancelled, vm.state.value.agentRun!!.outcome)
    }

    @Test
    fun cancel_whenIdle_isNoOp() = runTest(dispatcher) {
        val src = RecordingSource()
        val vm = ChatViewModel(src)
        vm.cancel()
        assertEquals("no cancel sent when no turn in flight", 0, src.cancelCount)
    }

    @Test
    fun workspaceSwitchBuildFailureKeepsCurrentSourceAlive() = runTest(dispatcher) {
        val original = StubSource()
        val vm = ChatViewModel(original)

        val switched = vm.switchWorkspaceSource(
            projectId = "10000000-0000-4000-8000-000000000001",
            createSource = { UnavailableConversationSource("PRoot 授权阻塞") },
        )

        assertFalse(switched)
        assertFalse("the current source must survive replacement build failure", original.closed)
        assertNull(vm.sourceProjectId.value)
        assertTrue(vm.state.value.error!!.message.contains("PRoot 授权阻塞"))
    }

    @Test
    fun workspaceSwitchClosesOldSourceAndStartsRealNewSession() = runTest(dispatcher) {
        val original = StubSource()
        val replacement = SessionControlSource()
        val vm = ChatViewModel(original)
        val projectId = "10000000-0000-4000-8000-000000000001"

        val switched = vm.switchWorkspaceSource(
            projectId = projectId,
            createSource = { replacement },
        )
        runCurrent()

        assertTrue(switched)
        assertTrue(original.closed)
        assertEquals(projectId, vm.sourceProjectId.value)
        assertEquals(listOf("new"), replacement.operations)
    }

    @Test
    fun workspaceSwitchReusingCurrentSourceKeepsItAliveForSuccessiveNewSessions() = runTest(dispatcher) {
        val reused = SessionControlSource()
        reused.active.value = ActivatedSession("existing", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code)
        val vm = ChatViewModel(reused)

        repeat(2) { index ->
            assertTrue(vm.switchWorkspaceSource(projectId = null, createSource = { reused }))
            runCurrent()
            assertFalse("a reused source still owns the next session", reused.closed)
            assertEquals(List(index + 1) { "new" }, reused.operations)
            reused.active.value = ActivatedSession("created-$index", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code)
            runCurrent()
            assertEquals("created-$index", vm.state.value.session.id)
            assertTrue(vm.state.value.sessionReady)
            assertFalse(vm.state.value.sessionTransitioning)
            assertSame(reused, vm.engineSource.value)
        }
    }

    @Test
    fun workspaceSwitchPersistenceFailureKeepsCurrentSourceAlive() = runTest(dispatcher) {
        val original = StubSource()
        val replacement = SessionControlSource()
        val vm = ChatViewModel(original)

        val switched = vm.switchWorkspaceSource(
            projectId = "10000000-0000-4000-8000-000000000001",
            createSource = { replacement },
            persistSelection = { error("injected index write failure") },
        )

        assertFalse(switched)
        assertFalse("the current source must survive persistence failure", original.closed)
        assertTrue("the uncommitted replacement must be released", replacement.closed)
        assertNull(vm.sourceProjectId.value)
        assertTrue(vm.state.value.error!!.message.contains("index write failure"))
    }

    @Test
    fun workspaceSwitchRefusesRunningBackgroundTaskBeforeBuildingReplacement() = runTest(dispatcher) {
        val original = StubSource()
        val vm = ChatViewModel(original)
        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("background", TaskStatusDto.RUNNING, null, null))
        var built = false

        val switched = vm.switchWorkspaceSource(
            projectId = "project-b",
            createSource = { built = true; SessionControlSource() },
        )

        assertFalse(switched)
        assertFalse(built)
        assertFalse(original.closed)
        assertTrue(vm.state.value.activeBackgroundTaskIds.contains("background"))
        assertSame(original, vm.engineSource.value)
    }

    @Test
    fun backgroundWorkPublishedDuringBuildKeepsOriginalSource() = runTest(dispatcher) {
        val original = StubSource()
        val replacement = SessionControlSource()
        val vm = ChatViewModel(original)
        var persisted = false

        val switched = vm.switchWorkspaceSource(
            projectId = "project-b",
            createSource = {
                vm.reduceClientEvent(ClientEvent.TaskStatusChanged("background", TaskStatusDto.RUNNING, null, null))
                replacement
            },
            persistSelection = { persisted = true },
        )

        assertFalse(switched)
        assertFalse(persisted)
        assertFalse(original.closed)
        assertTrue(replacement.closed)
        assertSame(original, vm.engineSource.value)
    }

    @Test
    fun backgroundWorkArrivingDuringPersistenceRollsBackAndKeepsRuntime() = runTest(dispatcher) {
        val original = StubSource()
        val replacement = SessionControlSource()
        val vm = ChatViewModel(original)
        val persisted = CompletableDeferred<Unit>()
        val releasePersistence = CompletableDeferred<Unit>()
        var durableSelection = "global"
        var rollbackCount = 0
        val switch = async(start = CoroutineStart.UNDISPATCHED) {
            vm.switchWorkspaceSource(
                projectId = "project-b",
                createSource = { replacement },
                persistSelection = {
                    durableSelection = "project-b"
                    persisted.complete(Unit)
                    releasePersistence.await()
                },
                rollbackSelection = { durableSelection = "global"; rollbackCount++ },
            )
        }
        persisted.await()
        vm.reduceClientEvent(ClientEvent.TaskStatusChanged("background", TaskStatusDto.RUNNING, null, null))
        releasePersistence.complete(Unit)

        assertFalse(switch.await())
        assertEquals("global", durableSelection)
        assertEquals(1, rollbackCount)
        assertFalse(original.closed)
        assertTrue(replacement.closed)
        assertTrue(vm.state.value.activeBackgroundTaskIds.contains("background"))
        assertSame(original, vm.engineSource.value)
    }

    @Test
    fun failedPartialSelectionWriteInvokesRollbackWithoutClosingOriginal() = runTest(dispatcher) {
        val original = StubSource()
        val replacement = SessionControlSource()
        val vm = ChatViewModel(original)
        var selection = "global"

        val switched = vm.switchWorkspaceSource(
            projectId = "project-b",
            createSource = { replacement },
            persistSelection = { selection = "project-b"; error("injected scope write failure") },
            rollbackSelection = { selection = "global" },
        )

        assertFalse(switched)
        assertEquals("global", selection)
        assertFalse(original.closed)
        assertTrue(replacement.closed)
        assertSame(original, vm.engineSource.value)
    }

    @Test
    fun cancelledSelectionWriteRollsBackInNonCancellableContext() = runTest(dispatcher) {
        val original = StubSource()
        val replacement = SessionControlSource()
        val vm = ChatViewModel(original)
        val persisted = CompletableDeferred<Unit>()
        var selection = "global"
        var rolledBack = false
        val switch = async(start = CoroutineStart.UNDISPATCHED) {
            vm.switchWorkspaceSource(
                projectId = "project-b",
                createSource = { replacement },
                persistSelection = {
                    selection = "project-b"
                    persisted.complete(Unit)
                    CompletableDeferred<Unit>().await()
                },
                rollbackSelection = {
                    kotlinx.coroutines.yield()
                    selection = "global"
                    rolledBack = true
                },
            )
        }
        persisted.await()
        switch.cancel()
        switch.join()

        assertTrue(rolledBack)
        assertEquals("global", selection)
        assertFalse(original.closed)
        assertTrue(replacement.closed)
        assertSame(original, vm.engineSource.value)
    }

    @Test
    fun projectRecoveryReplacesWrongInitialResumeAfterProcessDeath() = runTest(dispatcher) {
        val savedState = SavedStateHandle(
            mapOf(
                "chat.session.id" to "project-session",
                "chat.session.title" to "项目会话",
                "chat.isNew" to false,
            ),
        )
        val wrongGlobalSource = SessionControlSource()
        val projectSource = SessionControlSource()
        val vm = ChatViewModel(wrongGlobalSource, savedState)
        runCurrent()

        assertTrue(vm.state.value.sessionTransitioning)
        assertEquals(listOf("resume:project-session"), wrongGlobalSource.operations)

        val switched = vm.switchWorkspaceSource(
            projectId = "10000000-0000-4000-8000-000000000001",
            target = SessionRef("project-session", "项目会话"),
            newSession = false,
            replacePendingTransition = true,
            createSource = { projectSource },
        )
        runCurrent()

        assertTrue(switched)
        assertTrue(wrongGlobalSource.closed)
        assertEquals(listOf("resume:project-session"), projectSource.operations)
        assertEquals(
            "10000000-0000-4000-8000-000000000001",
            vm.sourceProjectId.value,
        )
    }

    @Test
    fun send_afterCancel_isAllowed() = runTest(dispatcher) {
        val src = RecordingSource()
        val vm = ChatViewModel(src)
        vm.send("first")
        vm.cancel()
        // Once cancelled, a new turn must be accepted.
        vm.send("second")
        assertEquals(listOf("first", "second"), src.submitted)
    }

    // --- orphaned-turn guard (session switch mid-stream) ------------------

    @Test
    fun openSession_midStream_dropsStaleDelta_doesNotMutateNewSession() = runTest(dispatcher) {
        val src = EmittingSource()
        val vm = ChatViewModel(src)

        // Turn 1 begins streaming into session A.
        vm.send("hi from A")
        src.stream.emit(ReplyEvent.Delta("partial A"))
        assertTrue(vm.state.value.streaming)
        assertEquals("partial A", vm.state.value.streamingMessage?.text)

        // Switch to a DIFFERENT session mid-stream (the orphaned-turn scenario).
        val sessB = SessionRef(id = "B", title = "会话 B")
        vm.openSession(sessB)
        assertEquals(sessB, vm.state.value.session)
        assertFalse("switching sessions clears streaming", vm.state.value.streaming)
        val transcriptAfterSwitch = vm.state.value.messages

        // The OLD turn's coroutine is still alive for one more emission: a late
        // Delta + End from turn 1 must NOT land in session B's transcript.
        src.stream.emit(ReplyEvent.Delta(" LATE-LEAK"))
        src.stream.emit(ReplyEvent.End)

        assertEquals(
            "stale turn must not append to the new session",
            transcriptAfterSwitch,
            vm.state.value.messages,
        )
        assertFalse("stale End must not flip streaming back", vm.state.value.streaming)
    }

    @Test
    fun newChat_midStream_dropsStaleEnd_keepsFreshChatEmpty() = runTest(dispatcher) {
        val src = EmittingSource()
        val vm = ChatViewModel(src)

        vm.send("hi")
        src.stream.emit(ReplyEvent.Delta("streaming…"))
        vm.newChat()
        assertTrue(vm.state.value.isNew)
        assertTrue("a fresh chat starts empty", vm.state.value.messages.isEmpty())

        // Stale events from the abandoned turn arrive after the reset.
        src.stream.emit(ReplyEvent.Delta("ghost"))
        src.stream.emit(ReplyEvent.End)

        assertTrue("stale delta must not populate the new chat", vm.state.value.messages.isEmpty())
        assertFalse(vm.state.value.streaming)
    }

    @Test
    fun newTurnAfterSwitch_streamsNormally_intoNewSession() = runTest(dispatcher) {
        val src = EmittingSource()
        val vm = ChatViewModel(src)

        vm.send("A")
        src.stream.emit(ReplyEvent.Delta("a-reply"))
        vm.openSession(SessionRef(id = "B", title = "B"))

        // A genuinely new turn in session B must stream normally (the guard only
        // drops the SUPERSEDED turn, never the current one).
        vm.send("B")
        src.stream.emit(ReplyEvent.Delta("b-reply"))
        src.stream.emit(ReplyEvent.End)

        val ai = vm.state.value.messages.filter { it.role == Role.Ai }
        assertEquals(1, ai.size)
        assertEquals("b-reply", ai.single().text)
        assertFalse(vm.state.value.streaming)
    }

    @Test
    fun resumeSession_cancelsEngineTurnBeforeSubmittingResume() = runTest(dispatcher) {
        val gate = CompletableDeferred<Unit>()
        val src = SessionControlSource(cancelGate = gate)
        val vm = ChatViewModel(src)
        vm.send("still running")

        vm.resumeSession(SessionRow("B", "会话 B", 1, "刚刚", mode = com.lingxi.code.model.SessionMode.Code))
        runCurrent()

        assertEquals(listOf("cancel"), src.operations)
        assertTrue(vm.state.value.sessionTransitioning)
        assertFalse(vm.state.value.sessionReady)

        gate.complete(Unit)
        runCurrent()

        assertEquals(listOf("cancel", "resume:B"), src.operations)
        assertTrue("resume remains gated until SessionResumed arrives", vm.state.value.sessionTransitioning)

        src.active.value = ActivatedSession(
            sessionId = "B",
            transcript = listOf(Message(Role.User, "authoritative")),
            kind = SessionActivationKind.Resumed,
            mode = com.lingxi.code.model.SessionMode.Code,
        )
        runCurrent()

        assertFalse(vm.state.value.sessionTransitioning)
        assertTrue(vm.state.value.sessionReady)
        assertEquals(listOf("authoritative"), vm.state.value.messages.map { it.text })
    }

    @Test
    fun reconnectRemainsBlockedUntilCancellationIsAcknowledged() = runTest(dispatcher) {
        val gate = CompletableDeferred<Unit>()
        val source = SessionControlSource(cancelGate = gate)
        val vm = ChatViewModel(source)
        vm.send("work")
        vm.cancel()
        runCurrent()
        assertFalse(vm.state.value.streaming)
        assertTrue(vm.state.value.cancellationInFlight)
        assertTrue(vm.state.value.blocksEngineReconnect(hasPendingPermission = false))
        gate.complete(Unit)
        runCurrent()
        assertFalse(vm.state.value.cancellationInFlight)
        assertFalse(vm.state.value.blocksEngineReconnect(hasPendingPermission = false))
    }

    @Test
    fun newChat_cancelsEngineTurnBeforeSubmittingNewSession() = runTest(dispatcher) {
        val gate = CompletableDeferred<Unit>()
        val src = SessionControlSource(cancelGate = gate)
        val vm = ChatViewModel(src)
        vm.send("still running")

        vm.newChat()
        runCurrent()
        assertEquals(listOf("cancel"), src.operations)

        gate.complete(Unit)
        runCurrent()
        assertEquals(listOf("cancel", "new"), src.operations)
        assertFalse(vm.state.value.sessionReady)
    }

    @Test
    fun resumeFailure_isVisibleAndKeepsComposerBlocked() = runTest(dispatcher) {
        val src = SessionControlSource(resumeFailure = IllegalStateException("session file missing"))
        val vm = ChatViewModel(src)

        vm.resumeSession(SessionRow("missing", "丢失会话", 0, "刚刚", mode = com.lingxi.code.model.SessionMode.Code))
        runCurrent()

        assertFalse(vm.state.value.sessionTransitioning)
        assertFalse(vm.state.value.sessionReady)
        assertTrue(vm.state.value.error!!.message.contains("session file missing"))

        vm.send("must not reach the wrong engine session")
        assertEquals(0, src.submitCount)
        assertTrue(vm.state.value.messages.isEmpty())
    }

    @Test
    fun zeroMessageSessionUsesExplicitEmptyResumeAndKeepsItsId() = runTest(dispatcher) {
        val src = SessionControlSource()
        val vm = ChatViewModel(src)
        val uuid = "19587a33-0725-48db-abca-8a2aed345f6b"

        vm.resumeSession(SessionRow(uuid, "空会话", 0, "刚刚", mode = com.lingxi.code.model.SessionMode.Code))
        runCurrent()

        assertEquals(listOf("resume:$uuid"), src.operations)
        assertEquals(uuid, vm.state.value.session.id)
        assertTrue(vm.state.value.sessionTransitioning)
    }

    // --- SavedStateHandle persistence / restore --------------------------

    @Test
    fun savedState_resumesEngineBeforeShowingAuthoritativeTranscript() = runTest(dispatcher) {
        val handle = SavedStateHandle(
            mapOf(
                "chat.session.id" to "s-keep",
                "chat.session.title" to "保留会话",
                "chat.draft" to "half-typed",
                "chat.isNew" to false,
            ),
        )
        val src = SessionControlSource()
        val vm = ChatViewModel(src, handle)
        runCurrent()

        assertEquals(listOf("resume:s-keep"), src.operations)
        assertEquals("s-keep", vm.state.value.session.id)
        assertTrue("cached transcript must not impersonate engine context", vm.state.value.messages.isEmpty())
        assertTrue(vm.state.value.sessionTransitioning)
        assertFalse(vm.state.value.sessionReady)
        assertEquals("half-typed", vm.restoredDraft)
        assertFalse("transcripts are not persisted in saved state", handle.contains("chat.transcript"))

        src.active.value = ActivatedSession(
            sessionId = "s-keep",
            transcript = listOf(
                Message(Role.User, "engine question"),
                Message(Role.Ai, "engine answer"),
            ),
            kind = SessionActivationKind.Resumed,
            mode = com.lingxi.code.model.SessionMode.Code,
        )
        runCurrent()

        assertTrue(vm.state.value.sessionReady)
        assertFalse(vm.state.value.sessionTransitioning)
        assertEquals(listOf("engine question", "engine answer"), vm.state.value.messages.map { it.text })
        val restoredAnswer = vm.state.value.messages.last()
        assertEquals(
            AgentRunOutcome.Finished,
            vm.state.value.agentRunsByMessageId[restoredAnswer.id]?.outcome,
        )
    }

    @Test
    fun savedState_neverPersistsTranscript_evenAfterStreamingMessages() = runTest(dispatcher) {
        val handle = SavedStateHandle()
        val source = EmittingSource()
        val vm = ChatViewModel(source, handle)

        vm.send("question")
        source.stream.emit(ReplyEvent.Delta("answer"))
        source.stream.emit(ReplyEvent.End)
        runCurrent()

        assertEquals(listOf("question", "answer"), vm.state.value.messages.map { it.text })
        assertFalse("messages must stay out of Android's saved-state Bundle", handle.contains("chat.transcript"))
        assertEquals("new", handle.get<String>("chat.session.id"))
        assertEquals("新对话", handle.get<String>("chat.session.title"))
    }

    @Test
    fun savedState_clearsDraftOnSend() = runTest(dispatcher) {
        val handle = SavedStateHandle()
        val vm = ChatViewModel(RecordingSource(), handle)
        vm.onDraftChanged("about to send")
        assertEquals("about to send", vm.restoredDraft)
        vm.send("about to send")
        assertEquals("a sent draft is cleared from saved state", "", vm.restoredDraft)
    }

    @Test
    fun noSavedState_behavesAsBefore_restoredDraftEmpty() {
        // The reducer-test default (null handle) still starts from an explicit
        // empty "new chat" state with a blank restored draft.
        val vm = ChatViewModel(StubSource())
        assertEquals("", vm.restoredDraft)
        assertEquals(SessionRef(id = "new", title = "新对话"), vm.state.value.session)
        assertTrue(vm.state.value.isNew)
    }

    @Test
    fun sourceGeneration_survivesRecomposition_andReplacesOnlyOnReconnect() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val replacement = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = 7)
        var factoryCalls = 0

        vm.ensureSource(7) {
            factoryCalls++
            replacement
        }
        assertEquals("rotation with the same token must retain the live source", 0, factoryCalls)
        assertEquals(0, original.closeCount)

        vm.ensureSource(8) {
            factoryCalls++
            replacement
        }
        runCurrent()

        assertEquals(1, factoryCalls)
        assertEquals("reconnect must release the superseded native source", 1, original.closeCount)
        assertEquals("a prepared source must not receive a second session command", 0, replacement.newSessionCount)
        assertTrue(vm.state.value.sessionTransitioning)
        assertFalse(vm.state.value.sessionReady)
    }

    @Test
    fun enginePreparationReturnsBeforeNativeConstructionAndAdoptsOnMain() = runTest(dispatcher) {
        val original = CloseTrackingSource(); val prepared = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        var calls = 0
        vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler)) { calls++; prepared }
        assertEquals("UI caller must return before native construction", 0, calls)
        assertTrue(vm.engineSource.value is ConnectingConversationSource)
        runCurrent()
        assertEquals(1, calls)
        assertSame(prepared, vm.engineSource.value)
        assertEquals(1, original.closeCount)
    }

    @Test
    fun reconnectWaitsForTheOldSessionOwnerAndTimeoutCanBeRetried() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val replacement = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code))
        var builds = 0
        val checked = mutableListOf<String>()
        vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler), awaitRelease = {
            checked += it
            assertEquals(1, original.closeCount)
            false
        }) { builds++; replacement }
        runCurrent()
        assertEquals(listOf("session-a"), checked)
        assertEquals(0, builds)
        assertEquals("session-a", vm.state.value.session.id)
        assertFalse(vm.state.value.sessionReady)
        assertNotNull(vm.state.value.error)
        vm.ensureSourceInBackground(1, StandardTestDispatcher(testScheduler), awaitRelease = {
            checked += it
            true
        }) { builds++; replacement }
        runCurrent()
        assertEquals(listOf("session-a", "session-a"), checked)
        assertEquals(1, builds)
        assertSame(replacement, vm.engineSource.value)
    }

    @Test
    fun reconnectWaitsForMediaAfterSessionReleaseBeforeBuilding() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val replacement = CloseTrackingSource()
        val mediaDrained = CompletableDeferred<Boolean>()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        vm.applyActivatedSession(ActivatedSession("session-a", emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code))
        var released = false
        var builds = 0
        vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler), awaitRelease = {
            assertEquals(1, original.closeCount)
            released = true
            true
        }, awaitMediaDrain = {
            assertTrue(released)
            mediaDrained.await()
        }) { builds++; replacement }
        runCurrent()
        assertTrue(released)
        assertEquals(0, builds)
        assertTrue(vm.engineSource.value is ConnectingConversationSource)
        mediaDrained.complete(true)
        runCurrent()
        assertEquals(1, builds)
        assertSame(replacement, vm.engineSource.value)
    }

    @Test
    fun reconnectWithoutSessionIdFailsClosedOnUnconfirmedMediaAndCanBeRetried() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val replacement = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        var builds = 0
        vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler), awaitMediaDrain = { false }) {
            builds++; replacement
        }
        runCurrent()
        assertEquals(1, original.closeCount)
        assertEquals(0, builds)
        assertEquals("移动端引擎当前不可用", vm.state.value.error?.message)
        vm.ensureSourceInBackground(1, StandardTestDispatcher(testScheduler), awaitMediaDrain = { true }) {
            builds++; replacement
        }
        runCurrent()
        assertEquals(1, builds)
        assertSame(replacement, vm.engineSource.value)
    }

    @Test
    fun cancellingReconnectWhileMediaDrainsReleasesReservationWithoutBuilding() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val pendingDrain = CompletableDeferred<Boolean>()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        val store = androidx.lifecycle.ViewModelStore().apply { put("chat", vm) }
        var leaseClosed = false
        var builds = 0
        vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler),
            awaitMediaDrain = { pendingDrain.await() },
            beginReplacement = { AutoCloseable { leaseClosed = true } },
        ) { builds++; CloseTrackingSource() }
        runCurrent()
        assertEquals(1, original.closeCount)
        assertFalse(leaseClosed)
        assertEquals(0, builds)
        store.clear()
        runCurrent()
        assertTrue(leaseClosed)
        assertEquals(0, builds)
    }

    @Test
    fun reconnectRechecksVoiceWorkBeforeClosingTheOwner() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val replacement = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        var checks = 0
        var builds = 0
        val io = StandardTestDispatcher(testScheduler)
        vm.ensureSourceInBackground(0, io, canReplace = { ++checks == 1 }) { builds++; replacement }
        runCurrent()
        assertEquals(2, checks)
        assertEquals(0, original.closeCount)
        assertEquals(0, builds)
        assertSame(original, vm.engineSource.value)

        vm.ensureSourceInBackground(0, io, canReplace = { true }) { builds++; replacement }
        runCurrent()
        assertEquals(1, original.closeCount)
        assertEquals(1, builds)
        assertSame(replacement, vm.engineSource.value)
    }

    @Test
    fun reconnectKeepsItsUuidReservationUntilOldSourceReleasesAndReplacementIsBound() = runTest(dispatcher) {
        val id = "89587a33-0725-48db-abca-8a2aed345f6b"
        val original = CloseTrackingSource()
        val replacement = CloseTrackingSource()
        val released = CompletableDeferred<Boolean>()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        vm.applyActivatedSession(ActivatedSession(id, emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code))
        vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler), awaitRelease = { released.await() },
            beginReplacement = {
                val token = SessionAdmissionGate.beginSourcePreparation(id) ?: return@ensureSourceInBackground null
                AutoCloseable { SessionAdmissionGate.finishSourcePreparation(token) }
            }) { replacement }
        runCurrent()
        assertNull(SessionAdmissionGate.beginCronReservation(id, "global", com.lingxi.code.model.SessionMode.Code, "/guest/exact.jsonl"))
        assertTrue(SessionAdmissionGate.permitsNewOwner("unrelated"))
        released.complete(true)
        runCurrent()
        assertSame(replacement, vm.engineSource.value)
        val token = checkNotNull(SessionAdmissionGate.beginCronReservation(id, "global", com.lingxi.code.model.SessionMode.Code, "/guest/exact.jsonl"))
        SessionAdmissionGate.finishCronReservation(token, committed = true)
    }

    @Test
    fun reconnectWaitsWithoutClosingTheOldSourceDuringCronAdmission() = runTest(dispatcher) {
        val id = "99587a33-0725-48db-abca-8a2aed345f6b"
        val original = CloseTrackingSource()
        val replacement = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        vm.applyActivatedSession(ActivatedSession(id, emptyList(), SessionActivationKind.Resumed, com.lingxi.code.model.SessionMode.Code))
        val cron = checkNotNull(SessionAdmissionGate.beginCronReservation(id, "global", com.lingxi.code.model.SessionMode.Code, "/guest/exact.jsonl"))
        try {
            vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler), beginReplacement = {
                val token = SessionAdmissionGate.awaitSourcePreparation(id)
                AutoCloseable { SessionAdmissionGate.finishSourcePreparation(token) }
            }) { replacement }
            runCurrent()
            assertEquals(0, original.closeCount)
            assertSame(original, vm.engineSource.value)
            SessionAdmissionGate.finishCronReservation(cron, committed = true)
            runCurrent()
            assertEquals(1, original.closeCount)
            assertSame(replacement, vm.engineSource.value)
        } finally { SessionAdmissionGate.finishCronReservation(cron, committed = true) }
    }

    @Test
    fun obsoleteBackgroundPreparationIsClosedWithoutReplacingTheNewGeneration() = runTest(dispatcher) {
        val original = CloseTrackingSource(); val obsolete = CloseTrackingSource(); val latest = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        val io = StandardTestDispatcher(testScheduler)
        vm.ensureSourceInBackground(0, io) { obsolete }
        vm.ensureSourceInBackground(1, io) { latest }
        runCurrent()
        assertSame(latest, vm.engineSource.value)
        assertEquals(1, obsolete.closeCount)
        assertEquals(1, original.closeCount)
        assertEquals(0, latest.closeCount)
    }

    @Test
    fun nativeHandleReturnedAfterViewModelDestructionIsClosed() = runTest(dispatcher) {
        val original = CloseTrackingSource(); val abandoned = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = -1)
        val store = androidx.lifecycle.ViewModelStore().apply { put("chat", vm) }
        vm.ensureSourceInBackground(0, StandardTestDispatcher(testScheduler)) { abandoned }
        store.clear()
        runCurrent()
        assertEquals(1, original.closeCount)
        assertEquals(1, abandoned.closeCount)
    }

    @Test
    fun cancelledPreparationClosesTheReturnedOwnedHandle() = runTest(dispatcher) {
        val abandoned = CloseTrackingSource()
        lateinit var pending: kotlinx.coroutines.Deferred<ConversationSource>
        pending = async(start = CoroutineStart.LAZY) {
            prepareConversationSource(dispatcher = StandardTestDispatcher(testScheduler)) {
                pending.cancel()
                abandoned
            }
        }
        pending.start()
        runCurrent()
        assertTrue(pending.isCancelled)
        assertEquals(1, abandoned.closeCount)
    }

    @Test
    fun cancelledPreparationKeepsABorrowedProcessSourceOpen() = runTest(dispatcher) {
        val borrowed = CloseTrackingSource()
        lateinit var pending: kotlinx.coroutines.Deferred<ConversationSource>
        pending = async(start = CoroutineStart.LAZY) {
            prepareConversationSource(borrowed, StandardTestDispatcher(testScheduler)) {
                pending.cancel()
                borrowed
            }
        }
        pending.start()
        runCurrent()
        assertTrue(pending.isCancelled)
        assertEquals(0, borrowed.closeCount)
    }

    @Test
    fun reconnect_handedTheLiveSourceBack_keepsItOpen() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = 1)

        vm.ensureSource(2) { original }
        runCurrent()

        assertEquals("the live source must not be destroyed as its own replacement", 0, original.closeCount)
        assertNull(vm.state.value.error)
    }

    @Test
    fun sourceGeneration_ignoresRestoredOlderToken() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = 7)
        var factoryCalls = 0

        vm.ensureSource(0) {
            factoryCalls++
            CloseTrackingSource()
        }
        runCurrent()

        assertEquals(0, factoryCalls)
        assertEquals(0, original.closeCount)
    }

    @Test
    fun reconnectFailure_keepsWorkingSource_andSurfacesError() = runTest(dispatcher) {
        val original = CloseTrackingSource()
        val vm = ChatViewModel(source = original, sourceGeneration = 1)

        vm.ensureSource(2) {
            UnavailableConversationSource("native engine failed to boot")
        }
        runCurrent()

        assertEquals("failed replacement must not destroy the current engine", 0, original.closeCount)
        assertTrue(vm.state.value.sessionReady)
        assertFalse(vm.state.value.sessionTransitioning)
        assertTrue(vm.state.value.error!!.message.contains("failed to boot"))
    }

    // --- pre-derived tool presentation ------------------------------------

    @Test
    fun toolRow_keepsItsHeaderWhenTheResultArrives_andGainsTheDisplay() {
        // The header rides the CALL and the display rides the RESULT — two wire
        // events for one row. Neither may be erased by the other's null.
        val vm = newVm()
        vm.reduce(
            ReplyEvent.ToolActivity(
                label = "调用工具 Edit…",
                id = "e1",
                tool = "Edit",
                status = AgentToolStatus.Running,
                header = header(),
            ),
        )
        vm.reduce(
            ReplyEvent.ToolActivity(
                label = "工具 Edit 完成",
                id = "e1",
                tool = "Edit",
                status = AgentToolStatus.Completed,
                display = display(),
            ),
        )

        val row = vm.state.value.agentRun!!.tools.single()
        assertEquals("e1", row.id)
        assertEquals(AgentToolStatus.Completed, row.status)
        assertEquals(ToolVerbUi.Update, row.header?.verb)
        assertEquals(HeadlineKindUi.Added, row.display?.headlineKind)

        val call = row.toToolCall()
        assertEquals("e1", call.id)
        assertEquals(AgentToolStatus.Completed, call.status)
        assertEquals(ToolVerbUi.Update, call.header?.verb)
    }

    @Test
    fun childTranscriptRejectsRowsWithoutHostIdentityAndStaleSnapshots() {
        val empty = SessionAgentTranscriptState()
        val row = com.lingxi.code.bindings.client.SessionAgentMessageRowDto(0uL, "host-id",
            MessageDto(transcriptUuid = null, role = "assistant", blocks = emptyList()), null)
        fun snapshot(vararg rows: com.lingxi.code.bindings.client.SessionAgentMessageRowDto) =
            ClientEvent.SessionAgentTranscript("session", "child", rows.toList(), 1uL, 1uL)
        assertSame(empty, empty.append(row.copy(messageUuid = "")))
        assertTrue(empty.snapshot(snapshot(row, row)).failed)
        assertTrue(empty.snapshot(snapshot(row.copy(messageIndex = 1uL))).failed)
        val loaded = empty.snapshot(snapshot(row))
        assertSame(loaded, loaded.append(row.copy(messageIndex = 2uL)))
        val live = loaded.append(row.copy(messageIndex = 2uL, messageUuid = "tail"))
        assertSame(live, live.snapshot(snapshot(row)))
        assertEquals(setOf(0uL, 2uL), live.rows.keys)
    }

    @Test
    fun childAgentTranscriptKeepsLiveTailAndFencesTombstonesBySessionAndAgent() {
        val vm = newVm()
        val session = vm.state.value.session.id
        fun row(index: ULong, id: String) = com.lingxi.code.bindings.client.SessionAgentMessageRowDto(
            index, id, MessageDto(transcriptUuid = "inner-$id", role = "assistant",
                blocks = listOf(MessageBlockDto.Text(id.toClientTextDto()))), null)
        fun push(id: String, index: ULong, agent: String = "child") =
            vm.reduceClientEvent(ClientEvent.SessionAgentMessage(session, agent, row(index, id)))
        fun snapshot(revision: ULong) = vm.reduceClientEvent(ClientEvent.SessionAgentTranscript(
            session, "child", listOf(row(0uL, "first"), row(2uL, "removed")), 3uL, revision))
        push("tail", 4uL)
        push("removed", 2uL)
        push("removed", 2uL, agent = "sibling")
        vm.reduceClientEvent(ClientEvent.SessionAgentTombstone(session, "child", "removed", true))
        snapshot(3uL)
        vm.reduceClientEvent(ClientEvent.SessionAgentTombstone("other-session", "child", "first", false))
        push("removed", 3uL)
        snapshot(1uL)
        val child = vm.state.value.agentTranscripts.getValue("child")
        assertEquals(3uL, child.revision)
        assertEquals(setOf(0uL, 4uL), child.rows.keys)
        assertEquals("removed", vm.state.value.agentTranscripts.getValue("sibling").rows.values.single().messageUuid)
        assertTrue(vm.state.value.messages.isEmpty())
    }

    @Test
    fun heartbeatsOnlyAdvanceExistingRunningToolsWithoutOverwritingLaterActivity() {
        val vm = newVm()
        fun beat(id: String, elapsed: Long) = vm.reduce(ReplyEvent.ToolActivity(
            "Running", id, "Read", AgentToolStatus.Running, elapsedMs = elapsed))
        val initial = vm.state.value
        beat("missing", 1_200)
        assertSame(initial, vm.state.value)
        vm.reduce(ReplyEvent.ToolActivity("Started", "r", "Read", AgentToolStatus.Running))
        vm.reduce(ReplyEvent.ReasoningDelta("Planning"))
        beat("r", 1_200)
        val running = vm.state.value
        assertTrue(running.agentRun!!.reasoningActive)
        assertEquals(1_200L, running.agentRun!!.tools.single().elapsedMs)
        beat("r", 1_700)
        beat("r", 900)
        assertSame(running, vm.state.value)
        vm.reduce(ReplyEvent.ToolActivity("Completed", "r", "Read", AgentToolStatus.Completed))
        val completed = vm.state.value
        beat("r", 4_000)
        assertSame(completed, vm.state.value)
    }

    @Test
    fun recoveredShellResultWithoutStartRetainsOutputAndCannotRecreateTheCommand() {
        val vm = newVm()
        vm.reduce(ReplyEvent.Thinking)
        vm.reduce(ReplyEvent.ShellTool(ShellToolUpdate.Finished(
            "orphan", "result", "", 0, 90L, ShellToolStatus.Completed, false)))
        val settled = vm.state.value
        assertEquals("result", settled.shellTools.single().stdout)
        assertEquals("", settled.shellTools.single().command)
        assertEquals(AgentToolStatus.Completed, settled.agentRun!!.tools.single().status)
        vm.reduce(ReplyEvent.ShellTool(ShellToolUpdate.Heartbeat("orphan", 5_000)))
        assertSame(settled, vm.state.value)
    }

    @Test
    fun toolHeartbeat_withoutHeader_doesNotEraseTheOneTheCallDelivered() {
        val vm = newVm()
        vm.reduce(
            ReplyEvent.ToolActivity(
                label = "调用工具 Edit…", id = "e1", tool = "Edit",
                status = AgentToolStatus.Running, header = header(),
            ),
        )
        vm.reduce(
            ReplyEvent.ToolActivity(
                label = "工具 Edit 运行中…", id = "e1", tool = "Edit",
                status = AgentToolStatus.Running, elapsedMs = 1_500L,
            ),
        )

        val row = vm.state.value.agentRun!!.tools.single()
        assertEquals(ToolVerbUi.Update, row.header?.verb)
        assertEquals(1_500L, row.elapsedMs)
    }

    @Test
    fun toggleToolCall_livesInTheViewModel_soRecycledRowsCannotLoseIt() {
        val vm = newVm()
        assertTrue(vm.state.value.expandedToolCalls.isEmpty())

        vm.toggleToolCall("e1")
        assertEquals(setOf("e1"), vm.state.value.expandedToolCalls)

        vm.toggleToolCall("e2")
        assertEquals(setOf("e1", "e2"), vm.state.value.expandedToolCalls)

        vm.toggleToolCall("e1")
        assertEquals(setOf("e2"), vm.state.value.expandedToolCalls)
    }

    @Test
    fun settledTurn_absorbsItsToolCalls_drivenThroughTheRealMessageCompletePath() = runTest(dispatcher) {
        // Every event here is a WIRE event, mapped by the same `mapReplyStream` /
        // `clientEventToReply` the engine source uses. The MessageComplete payload
        // is deliberately text-only because that is the ONLY shape the engine can
        // produce: `streaming_loop.rs` accumulates text/thinking into
        // `assistant_blocks` and routes ToolUse to a separate `tool_uses` field,
        // and `synthesize_message` lowers `assistant_blocks` alone. So the turn's
        // tool calls can only come from the live run trace.
        val vm = newVm()
        vm.driveWire(
            ClientEvent.TurnStarted(turnId = null),
            ClientEvent.TextDelta("好的".toClientTextDto()),
            ClientEvent.ToolUseStarted(
                id = "e1",
                tool = "Edit",
                inputJson = """{"file_path":"src/host.rs"}""",
                header = wireHeader(),
            ),
            ClientEvent.ToolUseResult(
                id = "e1", tool = "Edit", resultJson = """"ok"""", isError = false,
                display = wireDisplay(),
            ),
            ClientEvent.MessageComplete(
                stopReason = "end_turn",
                message = MessageDto(transcriptUuid = null, role = "assistant", blocks = listOf(MessageBlockDto.Text("好的".toClientTextDto()))),
            ),
        )

        // Premise check: the wire message really does arrive with no tool block.
        val wireOnly = messageDtoToMessage(
            MessageDto(transcriptUuid = null, role = "assistant", blocks = listOf(MessageBlockDto.Text("好的".toClientTextDto()))),
        )
        assertTrue(wireOnly.blocks.none { it is MessageContent.Tool })

        val settled = vm.state.value.messages.single()
        assertEquals(listOf("好的"), settled.blocks.filterIsInstance<MessageContent.Text>().map { it.text })
        val call = settled.blocks.filterIsInstance<MessageContent.Tool>().single().call
        assertEquals("e1", call.id)
        assertEquals(ToolVerbUi.Update, call.header?.verb)
        assertEquals(HeadlineKindUi.Added, call.display?.headlineKind)
        assertEquals(AgentToolStatus.Completed, call.status)
        // Moved, not copied: the run card must not draw the same row again.
        assertTrue("the run trace hands its rows over", vm.state.value.agentRun!!.tools.isEmpty())
    }

    @Test
    fun settledTurn_absorbsItsToolCalls_onTheTurnEndedPathTheMobileEngineActuallyTakes() =
        runTest(dispatcher) {
            // The mobile host never emits MessageComplete — `TurnWrapper::complete`
            // has no production caller there — so a real turn settles on TurnEnded.
            val vm = newVm()
            vm.driveWire(
                ClientEvent.TurnStarted(turnId = null),
                ClientEvent.TextDelta("查完了".toClientTextDto()),
                ClientEvent.ToolUseStarted(id = "g1", tool = "Grep", inputJson = "{}", header = wireHeader()),
                ClientEvent.ToolUseResult(
                    id = "g1", tool = "Grep", resultJson = """"ok"""", isError = false,
                    display = wireDisplay(),
                ),
                ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = "end_turn", cost = cost()),
            )

            val settled = vm.state.value.messages.single()
            assertEquals("查完了", settled.text)
            assertTrue((settled.sentAtMs ?: 0L) > 0)
            assertEquals(listOf("查完了"), settled.blocks.filterIsInstance<MessageContent.Text>().map { it.text })
            assertEquals("g1", settled.blocks.filterIsInstance<MessageContent.Tool>().single().call.id)
            assertTrue(vm.state.value.agentRun!!.tools.isEmpty())
        }

    @Test
    fun aSettledTurnsToolCalls_surviveTheNextTurnStarting() = runTest(dispatcher) {
        // The user-visible outcome: `send()` replaces `agentRun` wholesale, so a
        // turn whose tool calls live only there loses them the moment the user
        // asks the next question — and the conversation then reads differently
        // before and after a restart.
        val source = RecordingSource()
        val vm = ChatViewModel(source)
        vm.driveWire(
            ClientEvent.TurnStarted(turnId = null),
            ClientEvent.TextDelta("改好了".toClientTextDto()),
            ClientEvent.ToolUseStarted(id = "e1", tool = "Edit", inputJson = "{}", header = wireHeader()),
            ClientEvent.ToolUseResult(
                id = "e1", tool = "Edit", resultJson = """"ok"""", isError = false, display = wireDisplay(),
            ),
            ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = "end_turn", cost = cost()),
        )
        val turnOne = vm.state.value.messages.single()

        vm.send("再改一处")

        assertTrue("the fresh run starts empty", vm.state.value.agentRun!!.tools.isEmpty())
        val kept = vm.state.value.messages.first { it.id == turnOne.id }
        assertEquals(
            "turn N-1 keeps its tool call after turn N starts",
            "e1",
            kept.blocks.filterIsInstance<MessageContent.Tool>().single().call.id,
        )
    }

    @Test
    fun aToolOnlyTurn_stillLandsItsCallsInTheTranscript() = runTest(dispatcher) {
        // No text at all: a resume would rebuild this as an assistant bubble of
        // tool rows, so the live path must not silently drop them.
        val vm = newVm()
        vm.driveWire(
            ClientEvent.TurnStarted(turnId = null),
            ClientEvent.ToolUseStarted(id = "r1", tool = "Read", inputJson = "{}", header = wireHeader()),
            ClientEvent.ToolUseResult(
                id = "r1", tool = "Read", resultJson = """"ok"""", isError = false, display = wireDisplay(),
            ),
            ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = "end_turn", cost = cost()),
        )

        val settled = vm.state.value.messages.single()
        assertEquals(Role.Ai, settled.role)
        assertEquals("r1", settled.blocks.filterIsInstance<MessageContent.Tool>().single().call.id)
    }

    @Test
    fun shellCalls_stayInTheirTerminalCard_andAreNotAbsorbedTwice() = runTest(dispatcher) {
        val vm = newVm()
        vm.driveWire(
            ClientEvent.TurnStarted(turnId = null),
            ClientEvent.TextDelta("跑一下".toClientTextDto()),
            ClientEvent.ToolUseStarted(
                id = "sh1",
                tool = "bash",
                inputJson = """{"command":"echo ok","cwd":"/home/lingxi/lingxi"}""",
                header = currentToolHeaderFixture(label = "Bash"),
            ),
            ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = "end_turn", cost = cost()),
        )

        assertEquals(1, vm.state.value.shellTools.size)
        assertTrue(
            "a shell call already owns a terminal card — it must not become a bubble row too",
            vm.state.value.messages.single().blocks.none { it is MessageContent.Tool },
        )
        assertEquals(listOf("sh1"), vm.state.value.agentRun!!.tools.map { it.id })
    }

    @Test
    fun settlingTwice_doesNotDuplicateTheAbsorbedRows() {
        // MessageComplete then TurnEnded (the shape a non-mobile host emits) must
        // settle once — the MOVE out of the run trace is what makes it idempotent.
        val vm = newVm()
        vm.reduce(
            ReplyEvent.ToolActivity(
                label = "调用工具 Edit…", id = "e1", tool = "Edit",
                status = AgentToolStatus.Running, header = header(),
            ),
        )
        vm.reduce(ReplyEvent.Completed(Message(role = Role.Ai, text = "好的")))
        vm.reduce(ReplyEvent.End)

        assertEquals(1, vm.state.value.messages.size)
        assertEquals(
            listOf("e1"),
            vm.state.value.messages.single().blocks
                .filterIsInstance<MessageContent.Tool>().map { it.call.id },
        )
    }

    @Test
    fun completedMessageWithoutTime_onlyGetsItsLiveReceiptTime() {
        val vm = newVm()
        val message = Message(role = Role.Ai, text = "plain")
        vm.reduce(ReplyEvent.Completed(message))
        val settled = vm.state.value.messages.single()
        assertTrue((settled.sentAtMs ?: 0L) > 0L)
        assertEquals(message.copy(sentAtMs = settled.sentAtMs), settled)
    }

    @Test
    fun completedMessageWithNoBlocks_isLeftExactlyAsItArrived() {
        val vm = newVm()
        val message = Message(role = Role.Ai, text = "plain", sentAtMs = 1234L)
        vm.reduce(ReplyEvent.Completed(message))
        assertSame(message, vm.state.value.messages.single())
    }

    @Test fun providerDiagnosticWaitsForTurnEndAndNeverBecomesFlowSpeech() = runTest(dispatcher) {
        val vm = newVm()
        vm.send("question", origin = ConversationTurnOrigin.Flow)
        val result = async(start = CoroutineStart.UNDISPATCHED) { vm.turnCompletions.first() }
        vm.reduce(ReplyEvent.Thinking)
        val detail = "500 You have no credits remaining. Contact the provider."
        vm.reduce(ReplyEvent.Delta(detail))
        assertFalse(vm.state.value.creditsExhausted)
        assertEquals("", vm.state.value.confirmedSpeechPrefix)
        val marker = checkNotNull(clientEventToReply(ClientEvent.TerminalApiError(500u, "provider", "stop_sequence")))
        assertEquals(marker, retainedTurnEventToReply("""{"type":"terminal_api_error","api_error_status":500}"""))
        vm.reduce(marker)
        assertTrue(vm.state.value.creditsExhausted)
        assertTrue(vm.state.value.streaming)
        assertFalse(result.isCompleted)
        vm.reduce(ReplyEvent.End)
        assertEquals(ConversationTurnOutcome.Failed, result.await().outcome)
        assertEquals("", result.await().finalAssistantText)
        assertEquals(detail, vm.state.value.messages.last().text)
        assertEquals(AgentRunOutcome.Failed, vm.state.value.agentRun?.outcome)
        vm.reduceClientEvent(ClientEvent.ModelChanged("next", null))
        assertFalse(vm.state.value.creditsExhausted)
    }

    @Test fun creditDiagnosticsAreBoundedAndOrdinaryErrorsDoNotImplyQuota() {
        assertTrue(isCreditExhaustion(402, ""))
        assertTrue(isCreditExhaustion(null, "余额不足"))
        assertTrue(isCreditExhaustion(500, "error: insufficient_quota"))
        assertFalse(isCreditExhaustion(429, "too many requests"))
        assertFalse(isCreditExhaustion(500, "x".repeat(2048) + " quota_exhausted"))
        val vm = newVm()
        vm.reduce(ReplyEvent.Delta("normal answer!"))
        vm.reduce(ReplyEvent.Delta(" next"))
        assertEquals("normal answer!", vm.state.value.confirmedSpeechPrefix)
    }

    @Test
    fun exactTurnCompletionCarriesOriginOutcomeAndFinalText() = runTest(dispatcher) {
        val vm = newVm()
        vm.send("hello", origin = ConversationTurnOrigin.Flow)
        val completion = async(start = CoroutineStart.UNDISPATCHED) {
            vm.turnCompletions.first()
        }

        vm.reduce(ReplyEvent.Delta("final answer"))
        vm.reduce(ReplyEvent.Completed(Message(role = Role.Ai, text = "final answer")))

        assertEquals(
            ConversationTurnCompletion(
                token = 1,
                origin = ConversationTurnOrigin.Flow,
                outcome = ConversationTurnOutcome.Completed,
                finalAssistantText = "final answer",
            ),
            completion.await(),
        )
    }

    // --- plan checklist ---------------------------------------------------

    @Test
    fun planUpdated_replacesTheWholeChecklist_andAnEmptyListClearsIt() {
        val vm = newVm()
        vm.reduceClientEvent(
            ClientEvent.PlanUpdated(
                tasks = listOf(
                    PlanTaskDto(id = null, subject = "写代码", activeForm = null, state = PlanTaskStateDto.IN_PROGRESS),
                    PlanTaskDto(id = null, subject = "跑测试", activeForm = null, state = PlanTaskStateDto.PENDING),
                ),
            ),
        )
        assertEquals(listOf("写代码", "跑测试"), vm.state.value.planTasks.map { it.subject })

        // FULL-LIST replace, not a merge.
        vm.reduceClientEvent(
            ClientEvent.PlanUpdated(
                tasks = listOf(
                    PlanTaskDto(id = null, subject = "只剩这个", activeForm = null, state = PlanTaskStateDto.COMPLETED),
                ),
            ),
        )
        assertEquals(listOf("只剩这个"), vm.state.value.planTasks.map { it.subject })

        vm.reduceClientEvent(ClientEvent.PlanUpdated(tasks = emptyList()))
        assertTrue(vm.state.value.planTasks.isEmpty())
    }

    @Test
    fun newChat_clearsThePlanAndEveryToolExpansion() {
        val vm = newVm()
        vm.reduceClientEvent(
            ClientEvent.PlanUpdated(
                tasks = listOf(
                    PlanTaskDto(id = null, subject = "旧会话的任务", activeForm = null, state = PlanTaskStateDto.PENDING),
                ),
            ),
        )
        vm.toggleToolCall("e1")
        vm.togglePlanExpanded()
        assertTrue(vm.state.value.planTasks.isNotEmpty())

        vm.newChat()

        assertTrue("a plan belongs to the session that produced it", vm.state.value.planTasks.isEmpty())
        assertTrue(vm.state.value.expandedToolCalls.isEmpty())
        assertFalse(vm.state.value.planExpanded)
    }

    private fun header() = ToolHeaderUi(
        verb = ToolVerbUi.Update,
        label = "Update",
        primary = "src/host.rs",
        title = "Update(src/host.rs)",
    )

    private fun display() = ToolResultDisplayUi(
        headline = "Added 2 lines",
        headlineKind = HeadlineKindUi.Added,
        headlineArgs = listOf(2),
    )

    // --- real-wire fixtures ------------------------------------------------

    /**
     * Drive REAL engine events the way `EngineConversationSource.submit` does —
     * through [mapReplyStream], which maps each [ClientEvent] with
     * [clientEventToReply] (including the `MessageDto` → [Message] lowering) and
     * stops at the first terminal reply. Nothing about the resulting transcript
     * is hand-shaped, so a test written against it cannot pass on a [Message]
     * the engine could never emit.
     */
    private suspend fun ChatViewModel.driveWire(vararg events: ClientEvent) {
        mapReplyStream(flowOf(*events)).collect { reduce(it) }
    }

    private fun wireHeader() = ToolHeaderDto(
        verb = ToolVerbDto.UPDATE,
        icon = null,
        label = "Update",
        primary = "src/host.rs",
        qualifier = null,
        count = null,
        subLine = null,
        title = "Update(src/host.rs)",
    )

    private fun wireDisplay() = ToolResultDisplayDto(
        headline = "Added 2 lines",
        headlineKind = HeadlineKindDto.ADDED,
        headlineArgs = listOf(2u),
        diff = null,
        body = null,
        bodyLines = 0u,
        bodyTruncated = false,
        collapsed = false,
    )

    private fun cost() = CostDto(
        totalUsd = 0.0,
        inputTokens = 0u,
        outputTokens = 0u,
        apiCalls = 0u,
        sessionDurationSecs = 0u,
        formatted = "$0.00", byAccount = emptyList()
    )
    @Test fun appAuthoringWaitsForConfirmedSessionAndWorkspace() = runTest {
        val source = SessionControlSource()
        val vm = ChatViewModel(source = source)
        vm.startNewSession()
        runCurrent()
        val pending = async { vm.awaitAppAuthoringSession("/home/lingxi/source") }
        runCurrent()
        assertFalse(pending.isCompleted)
        source.active.value = ActivatedSession("restored-app-session", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code)
        runCurrent()
        assertFalse(pending.isCompleted)
        source.workspace.value = com.lingxi.code.project.SessionWorkspaceState("restored-app-session", "/home/lingxi/source", "/home/lingxi/source", emptyList(), "")
        testScheduler.advanceTimeBy(50)
        runCurrent()
        assertFalse(pending.isCompleted)
        source.workspace.value = com.lingxi.code.project.SessionWorkspaceState("restored-app-session", "/home/lingxi/source", "/home/lingxi/source", emptyList(), "/transcript")
        testScheduler.advanceTimeBy(50)
        runCurrent()
        assertEquals("restored-app-session", pending.await().sessionId)
        assertEquals("restored-app-session", vm.awaitAppAuthoringSession("/home/lingxi/source", "restored-app-session").sessionId)
    }

    @Test fun appAuthoringRejectsConfirmedSessionInAnotherDirectory() = runTest {
        val source = SessionControlSource()
        val vm = ChatViewModel(source = source)
        source.active.value = ActivatedSession("app-session", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code)
        source.workspace.value = com.lingxi.code.project.SessionWorkspaceState("app-session", "/home/lingxi/other", "/home/lingxi/other", emptyList(), "/transcript")
        runCurrent()
        val failure = runCatching { vm.awaitAppAuthoringSession("/home/lingxi/source", "app-session") }.exceptionOrNull()
        assertTrue(failure is IllegalStateException)
        assertTrue(failure!!.message!!.contains("切换目录"))
    }

    @Test fun recoveredAuthoringSessionPassesExplicitDirectoryToOrdinaryEngine() = runTest {
        val previous = SessionControlSource()
        val reused = SessionControlSource()
        reused.workspace.value = com.lingxi.code.project.SessionWorkspaceState("old-session", "/home/lingxi/moved", "/home/lingxi/source", emptyList(), "/transcript")
        val vm = ChatViewModel(source = previous)
        assertTrue(vm.switchWorkspaceSource(projectId = "authoring-project", newSessionDirectory = "/home/lingxi/source", createSource = { reused }))
        runCurrent()
        assertTrue(reused.operations.contains("new:/home/lingxi/source"))
        assertFalse(vm.state.value.sessionReady)
    }

}
