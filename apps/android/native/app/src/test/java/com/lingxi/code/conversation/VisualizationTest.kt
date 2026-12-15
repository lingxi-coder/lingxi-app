package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.bindings.client.MessageBlockDto
import com.lingxi.code.bindings.client.MessageDto
import com.lingxi.code.bindings.client.VisualizationBlockStatusDto
import com.lingxi.code.bindings.client.VisualizationContextDto
import com.lingxi.code.bindings.client.VisualizationRefDto
import com.lingxi.code.bindings.runtime.VisualizationResponseDto
import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Inline visualizations: live slots, replay, the retained decoder and follow-ups. */
@OptIn(ExperimentalCoroutinesApi::class)
class VisualizationTest {
    @Test fun cacheOnlySuccessfulBundledScriptsForTheRunningBuild() {
        val cache = VisualizationLibraryCache()
        var calls = 0
        fun fetch(path: String, version: Int = 1, status: Int = 200) = cache.serve(version, path) {
            VisualizationResponseDto(status.toUShort(), "text/javascript", emptyList(), byteArrayOf((++calls).toByte()))
        }
        val path = "/asset/d3.min.js"
        fetch(path, status = 404)
        val first = fetch(path).body.inputStream()
        val second = fetch(path).body.inputStream()
        assertEquals(2, calls)
        assertEquals(2, first.read())
        assertEquals(-1, first.read())
        assertEquals(2, second.read())
        fetch(path, version = 2)
        assertEquals(3, calls)
        for (resource in listOf("/document/one", "/shell.html", "/asset/unknown.js", "/preferences", "/dataset")) {
            repeat(2) { fetch(resource) }
        }
        assertEquals(13, calls)
    }

    private val dispatcher = UnconfinedTestDispatcher()
    private val chart = VisualizationRef("chart", 2u)

    @Before fun setMain() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() = Dispatchers.resetMain()

    private class StubSource : ConversationSource {
        override fun submit(text: String): Flow<ReplyEvent> = emptyFlow()
    }

    private class FollowupSource : ConversationSource {
        val contexts = mutableListOf<VisualizationRef?>()
        private val never = MutableSharedFlow<ReplyEvent>()
        suspend fun emit(event: ReplyEvent) { never.emit(event) }
        override fun submit(text: String): Flow<ReplyEvent> = never.asSharedFlow()
        override fun submit(
            text: String,
            images: List<ImageRefDto>,
            turnId: Long,
            visualizationContext: VisualizationRef?,
        ): Flow<ReplyEvent> {
            contexts += visualizationContext
            return never.asSharedFlow()
        }
    }

    @Test fun initialSessionAnnouncementPreservesLiveWidgetAndItsReplyCollector() = runTest(dispatcher) {
        val source = FollowupSource()
        val vm = ChatViewModel(source)
        vm.send("Draw a bicycle")
        runCurrent()
        source.emit(ReplyEvent.Visualization(VisualizationBlockStatus.Ready, chart))
        runCurrent()
        val before = vm.state.value

        vm.applyActivatedSession(ActivatedSession("first-session", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code))

        assertEquals("first-session", vm.state.value.session.id)
        assertEquals(before.messages, vm.state.value.messages)
        assertEquals(before.streamingMessage, vm.state.value.streamingMessage)
        assertTrue(vm.state.value.streaming)
        source.emit(ReplyEvent.Delta("After the bicycle"))
        runCurrent()
        assertEquals("After the bicycle", vm.state.value.streamingMessage?.text)
        assertEquals(chart, buildChatRenderItems(vm.state.value).filterIsInstance<ChatRenderItem.Visualization>().single().reference)
        source.emit(ReplyEvent.End)
        runCurrent()
    }

    @Test fun repeatedOrForeignBootstrapCannotInvalidateTheLiveWidget() = runTest(dispatcher) {
        val source = FollowupSource()
        val vm = ChatViewModel(source)
        vm.applyActivatedSession(ActivatedSession("active", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code))
        vm.send("Draw a bicycle")
        runCurrent()
        source.emit(ReplyEvent.Visualization(VisualizationBlockStatus.Ready, chart))
        runCurrent()
        val before = vm.state.value

        for (id in listOf("active", "delayed-bootstrap")) {
            vm.applyActivatedSession(ActivatedSession(id, emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code))
            assertEquals(before, vm.state.value)
        }
        source.emit(ReplyEvent.Delta("Still streaming"))
        runCurrent()
        assertEquals("Still streaming", vm.state.value.streamingMessage?.text)
        source.emit(ReplyEvent.End)
        runCurrent()
    }

    @Test fun aPendingSlotSettlesInPlaceAndProseContinuesAfterIt() {
        val vm = ChatViewModel(StubSource())
        vm.reduce(ReplyEvent.Thinking)
        vm.reduce(ReplyEvent.Delta("Here is the chart:"))
        vm.reduce(ReplyEvent.Visualization(VisualizationBlockStatus.Pending, null))
        vm.reduce(ReplyEvent.Visualization(VisualizationBlockStatus.Ready, chart))
        vm.reduce(ReplyEvent.Delta("Notice the dip."))

        val live = buildChatRenderItems(vm.state.value)
        val slot = live.filterIsInstance<ChatRenderItem.Visualization>().single()
        assertEquals(VisualizationSlotStatus.Ready, slot.status)
        assertEquals(chart, slot.reference)
        assertEquals(
            listOf("Here is the chart:", "Notice the dip."),
            live.filterIsInstance<ChatRenderItem.Streaming>().map { it.message.text },
        )

        vm.reduce(ReplyEvent.End)
        val settled = buildChatRenderItems(vm.state.value)
        // The same keys before and after settling: the WebView is not remounted.
        assertEquals(live.map { it.key }, settled.filter { it !is ChatRenderItem.AgentRun }.map { it.key })
        assertEquals("Here is the chart:Notice the dip.", vm.state.value.messages.last().text)
    }

    @Test fun discardedOrAbandonedPlaceholdersLeaveNoRow() {
        val vm = ChatViewModel(StubSource())
        vm.reduce(ReplyEvent.Thinking)
        vm.reduce(ReplyEvent.Visualization(VisualizationBlockStatus.Pending, null))
        vm.reduce(ReplyEvent.Visualization(VisualizationBlockStatus.Discarded, null))
        assertTrue(vm.state.value.streamingMessage?.blocks.orEmpty().isEmpty())

        vm.reduce(ReplyEvent.Delta("text"))
        vm.reduce(ReplyEvent.Visualization(VisualizationBlockStatus.Pending, null))
        vm.reduce(ReplyEvent.End)
        assertTrue(
            vm.state.value.messages.flatMap { it.blocks }.none { it is MessageContent.Visualization },
        )
        assertTrue(buildChatRenderItems(vm.state.value).none { it is ChatRenderItem.Visualization })
    }

    @Test fun aReadySlotWithoutAReferenceRendersUnavailable() {
        val message = Message(role = Role.Ai, text = "")
            .applyingVisualizationBlock(VisualizationBlockStatus.Pending, null)
            .applyingVisualizationBlock(VisualizationBlockStatus.Ready, null)
        assertEquals(
            listOf(MessageContent.Visualization(VisualizationSlotStatus.Unavailable, null)),
            message.blocks,
        )
    }

    @Test fun replayRestoresWidgetsAndTheUserChip() {
        val messages = transcriptFromDtos(
            listOf(
                MessageDto(
                    transcriptUuid = null, role = "assistant",
                    blocks = listOf(
                        MessageBlockDto.Text("Chart:".toClientTextDto()),
                        MessageBlockDto.Visualization(VisualizationRefDto("chart", 1u)),
                        MessageBlockDto.Visualization(null),
                    ),
                ),
                MessageDto(
                    transcriptUuid = null, role = "user",
                    blocks = listOf(MessageBlockDto.Text("Why the dip?".toClientTextDto())),
                    visualizationContext = VisualizationContextDto("chart", 1u, "Sales"),
                ),
            ),
        )
        assertEquals(
            listOf(
                MessageContent.Text("Chart:"),
                MessageContent.Visualization(VisualizationSlotStatus.Ready, VisualizationRef("chart", 1u)),
                MessageContent.Visualization(VisualizationSlotStatus.Unavailable, null),
            ),
            messages[0].blocks,
        )
        assertEquals(VisualizationContextChip("chart", 1u, "Sales"), messages[1].visualizationContext)
    }

    @Test fun aMessageWithOnlyAWidgetStillRenders() {
        val messages = transcriptFromDtos(
            listOf(
                MessageDto(
                    transcriptUuid = null, role = "assistant",
                    blocks = listOf(MessageBlockDto.Visualization(VisualizationRefDto("chart", 1u))),
                ),
            ),
        )
        assertEquals(1, messages.size)
    }

    @Test fun liveAndRetainedEventsMapToTheSameReply() {
        assertEquals(
            ReplyEvent.Visualization(VisualizationBlockStatus.Ready, chart),
            clientEventToReply(
                ClientEvent.VisualizationBlock(VisualizationBlockStatusDto.READY, VisualizationRefDto("chart", 2u)),
            ),
        )
        assertEquals(
            ReplyEvent.Visualization(VisualizationBlockStatus.Ready, chart),
            retainedTurnEventToReply(
                """{"type":"visualization_block","status":"ready","reference":{"id":"chart","revision":2}}""",
            ),
        )
        assertEquals(
            ReplyEvent.Visualization(VisualizationBlockStatus.Ready, null),
            retainedTurnEventToReply(
                """{"type":"visualization_block","status":"ready","reference":{"id":"chart","revision":0}}""",
            ),
        )
        assertNull(retainedTurnEventToReply("""{"type":"visualization_block","status":"bogus"}"""))
    }

    @Test fun anAcceptedFollowupRidesTheNextPromptOnce() = runTest(dispatcher) {
        val source = FollowupSource()
        val vm = ChatViewModel(source)
        val followup = VisualizationFollowup("Why the dip?", VisualizationContextChip("chart", 2u, "Sales"))

        vm.offerVisualizationFollowup(followup)
        assertEquals(followup, vm.state.value.visualizationFollowup)
        vm.acceptVisualizationFollowup(followup)
        assertNull(vm.state.value.visualizationFollowup)
        assertEquals(followup.chip, vm.state.value.visualizationChip)

        vm.send("Why the dip?")
        runCurrent()
        assertEquals(listOf<VisualizationRef?>(chart), source.contexts)
        assertEquals(followup.chip, vm.state.value.messages.last().visualizationContext)
        assertNull(vm.state.value.visualizationChip)
    }

    @Test fun dismissingTheChipSendsAPlainPrompt() = runTest(dispatcher) {
        val source = FollowupSource()
        val vm = ChatViewModel(source)
        val followup = VisualizationFollowup("x", VisualizationContextChip("chart", 2u, "Sales"))
        vm.offerVisualizationFollowup(followup)
        vm.acceptVisualizationFollowup(followup)
        vm.clearVisualizationChip()

        vm.send("plain")
        runCurrent()
        assertEquals(listOf<VisualizationRef?>(null), source.contexts)
        assertNull(vm.state.value.messages.last().visualizationContext)
    }
}
