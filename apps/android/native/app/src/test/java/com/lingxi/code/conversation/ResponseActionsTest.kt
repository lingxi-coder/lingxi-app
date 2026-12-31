package com.lingxi.code.conversation

import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import kotlinx.coroutines.Job
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ResponseActionsTest {
    @Test fun onlyFinalProseOfSettledTurnsHasActions() {
        fun row(role: Role, id: String) = ChatRenderItem.Message(Message(role, id, id = id))
        val tool = ChatRenderItem.Tools(listOf(ToolCallUi(id = "read", tool = "Read")))
        val items = listOf(row(Role.User, "question"), row(Role.Ai, "checking"), tool,
            row(Role.Ai, "answer"), row(Role.User, "next"), row(Role.Ai, "working"), row(Role.Ai, "done"))
        assertEquals(setOf("answer"), finalReplyIds(items, streaming = true))
        assertEquals(setOf("answer", "done"), finalReplyIds(items, streaming = false))
        assertEquals(setOf("answer"), finalReplyIds(items + tool, streaming = false))
        val cancelled = ChatRenderItem.AgentRun(AgentRunState(1, active = false, outcome = AgentRunOutcome.Cancelled))
        assertEquals(setOf("answer"), finalReplyIds(items + cancelled, streaming = false))
    }

    @Test fun actionsRequireAssistantProse() {
        val message = Message(Role.Ai, "Reply")
        assertTrue(message.hasResponseActions())
        assertFalse(message.copy(role = Role.User).hasResponseActions())
        assertFalse(message.copy(text = "  \n").hasResponseActions())
        assertFalse(message.copy(loopWakeupStreak = 1u).hasResponseActions())
        assertFalse(message.copy(isNotice = true).hasResponseActions())
        val plan = MessageContent.Tool(ToolCallUi(id = "plan:1", tool = "ExitPlanMode", planMarkdown = "Plan"))
        assertFalse(message.copy(blocks = listOf(plan)).hasResponseActions())
        assertTrue(message.copy(blocks = listOf(plan, MessageContent.Text("Reply"))).hasResponseActions())
    }

    @Test fun onlyExplicitChoicesEmitAndTheyNeverContainLocalIdsOrText() {
        val sent = mutableListOf<ResponseReaction>()
        val actions = ResponseActions({ Job() }, sent::add)
        val localId = "private-message-with-session-key"
        assertNull(actions.rating(localId))
        assertTrue(sent.isEmpty())
        actions.select(localId, ResponseRating.Good)
        actions.select(localId, ResponseRating.Bad)
        actions.select(localId, ResponseRating.Bad)
        assertNull(actions.rating(localId))
        actions.select(localId, ResponseRating.Good)
        assertEquals(ResponseRating.Good, actions.rating(localId))
        assertEquals(listOf(1, 2, 3, 4), sent.map { it.revision })
        assertEquals(listOf("good", "bad", "none", "good"), sent.map { it.payload().getString("rating") })
        val responseId = sent.first().responseId
        assertEquals(4, responseId.version())
        sent.forEach { event ->
            val payload = event.payload()
            assertEquals(setOf("response_id", "revision", "rating", "platform"), payload.keys().asSequence().toSet())
            assertEquals(responseId.toString(), payload.getString("response_id"))
            assertEquals(event.revision, payload.getInt("revision"))
            assertEquals("android", payload.getString("platform"))
            assertFalse(payload.toString().contains(localId))
        }

        actions.select("other", ResponseRating.Bad)
        assertNotEquals(responseId, sent.last().responseId)
        assertEquals(1, sent.last().revision)
        assertEquals(ResponseRating.Good, actions.rating(localId))
        assertEquals(ResponseRating.Bad, actions.rating("other"))
    }

    @Test fun switchingOrStoppingPlaybackAffectsOnlyTheExplicitPlaybackJob() {
        val readings = mutableListOf<Pair<String, kotlinx.coroutines.CompletableJob>>()
        val actions = ResponseActions({ text -> Job().also { readings += text to it } }, { error("unexpected vote") })
        actions.toggleReading("1", "first")
        assertTrue(actions.isReading("1"))
        actions.toggleReading("2", "second")
        assertTrue(readings.first().second.isCancelled)
        assertFalse(actions.isReading("1"))
        assertTrue(actions.isReading("2"))
        readings.last().second.complete()
        assertFalse(actions.isReading("2"))
        actions.toggleReading("1", "first")
        actions.toggleReading("1", "first")
        assertTrue(readings.last().second.isCancelled)
        assertFalse(actions.isReading("1"))
        assertEquals(listOf("first", "second", "first"), readings.map { it.first })
    }
}
