package com.lingxi.code.remote

import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.conversation.DefaultConversationStrings
import com.lingxi.code.conversation.ExternalSendFailure
import com.lingxi.code.conversation.FakeRemoteSessionPort
import com.lingxi.code.conversation.RemoteConversationSource
import com.lingxi.code.conversation.remoteUpdate
import com.lingxi.code.conversation.sendComposerIfAdmitted
import com.lingxi.code.model.SessionRef
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class RemoteSessionHolderTest {
    private val dispatcher = UnconfinedTestDispatcher()

    @Before fun setMain() = Dispatchers.setMain(dispatcher)
    @After fun resetMain() = Dispatchers.resetMain()

    private fun open(holder: RemoteSessionHolder, port: FakeRemoteSessionPort) = holder.open(
        key = "account/host/s1",
        create = { RemoteConversationSource(port, "s1", "Pixel") },
        onCreated = { it.chat.beginExternalLoading(SessionRef("s1", "session")) },
        strings = DefaultConversationStrings,
    )

    @Test fun leavingDoesNotCancelAnAdmittedSendAndKeepsItsFailedDraft() = runTest(dispatcher) {
        val holder = RemoteSessionHolder()
        val port = FakeRemoteSessionPort()
        val gate = CompletableDeferred<Unit>()
        port.sendGate = gate
        val owner = open(holder, port)
        port.updates.emit(remoteUpdate(replace = true))
        val image = ImageRefDto("image/png", "AQID")
        owner.chat.send("draft", listOf(image))
        assertEquals(1, owner.chat.externalSendInFlight.value)
        holder.release("account/host/s1")
        gate.completeExceptionally(IllegalStateException("offline"))
        runCurrent()
        val reopened = open(holder, port)
        assertSame(owner, reopened)
        assertTrue(reopened.needsReattach)
        assertEquals(listOf(ExternalSendFailure("draft", listOf(image))), reopened.chat.externalSendFailures.value)
    }

    @Test fun unsentDraftPinsOwnerAndAnIdleOwnerIsReleased() = runTest(dispatcher) {
        val holder = RemoteSessionHolder()
        val port = FakeRemoteSessionPort()
        val owner = open(holder, port)
        owner.updateDraft("unsent")
        holder.release("account/host/s1")
        val reopened = open(holder, port)
        assertSame(owner, reopened)
        assertTrue(reopened.needsReattach)
        owner.updateDraft("")
        holder.release("account/host/s1")
        runCurrent()
        assertNotSame(owner, open(holder, port))
    }

    @Test fun sendAndImmediateLeaveCannotRestoreTheAlreadySubmittedDraft() = runTest(dispatcher) {
        val holder = RemoteSessionHolder()
        val port = FakeRemoteSessionPort()
        port.sendGate = CompletableDeferred()
        val owner = open(holder, port)
        val writes = mutableListOf<String>()
        owner.persistDraft = { writes.add(it) }
        port.updates.emit(remoteUpdate(replace = true))
        var draft = "submitted"
        owner.updateDraft(draft)
        sendComposerIfAdmitted(
            admitted = owner.chat.admitComposerSend(draft, hasImages = false),
            send = { owner.chat.send(draft) },
            clearDraft = { owner.updateDraft(""); draft = "" },
            removeAttachment = {},
            followTail = {},
        )
        holder.release("account/host/s1")
        val reopened = open(holder, port)
        assertSame(owner, reopened)
        reopened.restoreDraft { error("already submitted") }
        assertEquals("", reopened.savedDraft)
        assertEquals(listOf("submitted", ""), writes)
        port.sendGate!!.complete(Unit)
    }

    @Test fun aLateRestoreCannotResurrectTheDraftAfterAnEditAndClear() = runTest(dispatcher) {
        val owner = open(RemoteSessionHolder(), FakeRemoteSessionPort())
        val load = CompletableDeferred<String>()
        val restore = launch { owner.restoreDraft { load.await() } }
        owner.updateDraft("edited")
        owner.updateDraft("")
        load.complete("old draft")
        restore.join()
        assertEquals("", owner.savedDraft)
    }

    @Test fun restoringTheInitialDraftDoesNotRewriteIt() = runTest(dispatcher) {
        val owner = open(RemoteSessionHolder(), FakeRemoteSessionPort())
        owner.persistDraft = { error("unexpected write") }
        owner.restoreDraft { "unsent" }
        owner.restoreDraft { error("duplicate read") }
        assertEquals("unsent", owner.savedDraft)
    }

    @Test fun idleDraftReleasesSubscriptionAndReopeningFollowsExactlyOnce() = runTest(dispatcher) {
        val holder = RemoteSessionHolder()
        val port = FakeRemoteSessionPort()
        val owner = open(holder, port)
        owner.updateDraft("keep me")
        assertEquals(1, port.updates.subscriptionCount.value)
        holder.release("account/host/s1")
        runCurrent()
        assertEquals(0, port.updates.subscriptionCount.value)
        assertEquals("foreground:false", port.calls.last())
        val reopened = open(holder, port)
        assertSame(owner, reopened)
        assertEquals("keep me", reopened.savedDraft)
        assertTrue(reopened.source.resumeFollowing())
        assertTrue(!reopened.source.resumeFollowing())
        runCurrent()
        assertEquals(1, port.updates.subscriptionCount.value)
    }

    @Test fun voiceStopCompletesBeforeLeavingAndQuickReopenCancelsCleanup() = runTest(dispatcher) {
        val holder = RemoteSessionHolder()
        val port = FakeRemoteSessionPort()
        val owner = open(holder, port)
        val done = owner.retainVoice()
        owner.updateDraft("pending voice")
        holder.release("account/host/s1")
        assertEquals(1, port.updates.subscriptionCount.value)
        assertSame(owner, open(holder, port))
        done()
        runCurrent()
        assertEquals(1, port.updates.subscriptionCount.value)
        holder.release("account/host/s1")
        runCurrent()
        assertEquals(0, port.updates.subscriptionCount.value)
    }

    @Test fun failedSendLetsGoOfFeedAfterItSettles() = runTest(dispatcher) {
        val holder = RemoteSessionHolder()
        val port = FakeRemoteSessionPort()
        val owner = open(holder, port)
        port.updates.emit(remoteUpdate(replace = true))
        val gate = CompletableDeferred<Unit>()
        port.sendGate = gate
        owner.chat.send("not delivered")
        holder.release("account/host/s1")
        assertEquals(1, port.updates.subscriptionCount.value)
        gate.completeExceptionally(IllegalStateException("offline"))
        runCurrent()
        assertEquals(0, port.updates.subscriptionCount.value)
        assertEquals("not delivered", owner.chat.externalSendFailures.value.single().text)
    }

    @Test fun failedDraftRestoreIsSingleFlightAndNeverOverwritesNewInput() = runTest(dispatcher) {
        val owner = open(RemoteSessionHolder(), FakeRemoteSessionPort())
        owner.chat.send("failed")
        val failure = owner.chat.externalSendFailures.value.single()
        val gate = CompletableDeferred<Unit>()
        var decodes = 0
        val pending = launch { owner.restoreFailure(failure) { decodes++; gate.await(); emptyList() } }
        runCurrent()
        owner.restoreFailure(failure) { decodes++; emptyList() }
        owner.updateDraft("typed while restoring")
        gate.complete(Unit)
        pending.join()
        assertEquals(1, decodes)
        assertEquals("typed while restoring", owner.savedDraft)
        assertSame(failure, owner.chat.externalSendFailures.value.single())
        owner.updateDraft("")
        assertTrue(runCatching { owner.restoreFailure(failure) { error("corrupt image") } }.isFailure)
        assertSame(failure, owner.chat.externalSendFailures.value.single())
        owner.restoreFailure(failure) { emptyList() }
        assertEquals("failed", owner.savedDraft)
        assertTrue(owner.chat.externalSendFailures.value.isEmpty())
    }
}
