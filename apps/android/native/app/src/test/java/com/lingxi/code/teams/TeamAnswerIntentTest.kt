package com.lingxi.code.teams

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class TeamAnswerIntentTest {
    private val viewer = TeamMemberRef("alice", 4)
    private val channel = TeamMessageConversation("channel_1", "channel", "", listOf("user:alice"), 2, 1, 0,
        channelMemberGenerations = mapOf("user:alice" to 7L))
    private val question = TeamMessage("question", 1, "bot", "shared_bot", "Color?", 1, "change_1", false, null, null,
        taskId = "task_001", sharedBotId = "bot", waitId = "wait_001", artifactId = "protected")
    private val task = TeamTask("task_001", channel.id, "bot", viewer, "waiting", 1, 10_000, null, null,
        wait = TeamTaskWait("wait_001", "human_input", viewer, 9_000, "question"))

    @Test fun answerSurvivesReloadOnlyAsAnAnswerAndCannotOverwriteTheOriginalMessage() {
        val original = ComposerDraft("ordinary", targets = setOf("bot"))
        val answer = original.replyingTo(question, channel, viewer.uid, answerable = true)
        assertTrue(answer.text.isEmpty() && answer.targets.isEmpty())
        val restored = ComposerDraft.parse(JSONObject(answer.copy(text = "private").json().toString()))
        assertEquals("private", restored.text)
        assertEquals(original, restored.cancelReply())
        assertEquals(restored, restored.replyingTo(question.copy(authorKind = "user"), channel, viewer.uid, answerable = false))
        assertTrue(runCatching { ComposerDraft.parse(restored.json().put("kind", "message")) }.isFailure)
        assertTrue(runCatching { ComposerDraft.parse(restored.json().also { it.remove("answer") }) }.isFailure)
        assertTrue(runCatching { ComposerDraft.parse(JSONObject().put("text", "private")) }.isFailure)
        val intent = requireNotNull(restored.answer)
        fun valid(row: TeamMessage? = question, current: TeamMessageConversation = channel, active: TeamTask? = task,
                  me: TeamMemberRef = viewer, pending: Set<String> = emptySet(), now: Long = 1) =
            intent.verified(row, current, active?.let { mapOf(it.taskId to it) }.orEmpty(), me, pending, now)
        assertTrue(valid())
        assertFalse(valid(row = null))
        assertFalse(valid(row = question.copy(recalled = true)))
        assertFalse(valid(active = null))
        assertFalse(valid(active = task.copy(sharedBotId = "other")))
        assertNotNull(original.replyingTo(question, channel, viewer.uid, answerable = false).answer)
        assertNull(original.replyingTo(question.copy(artifactId = null), channel, viewer.uid, answerable = false).answer)
        assertFalse(valid(active = task.copy(state = "cancelled")))
        assertFalse(valid(active = task.copy(wait = task.wait?.copy(messageId = "other"))))
        assertFalse(valid(active = task.copy(wait = task.wait?.copy(waitId = "other"))))
        assertFalse(valid(current = channel.copy(channelMemberGenerations = emptyMap())))
        assertFalse(valid(current = channel.copy(channelMemberGenerations = mapOf("user:alice" to 8L))))
        assertFalse(valid(me = viewer.copy(generation = 5)))
        assertFalse(valid(pending = setOf("wait_001")))
        assertFalse(valid(now = 9_000))
    }

    @Test fun failedAnswerIsNeverRehydratedAsAnOrdinaryChannelMessage() {
        val payload = JSONObject().put("channelGeneration", 1).put("text", "private").put("waitId", "wait_001")
        val failed = JSONObject().put("action", "answerWait").put("payload", payload).put("error", "STALE_CHANNEL_MEMBERSHIP")
        assertNull(recoverChannelDraft(failed))
        assertNull(recoverChannelDraft(failed.put("action", "submit")))
    }
}
