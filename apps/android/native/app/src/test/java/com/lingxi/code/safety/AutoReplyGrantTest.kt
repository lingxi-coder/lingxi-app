package com.lingxi.code.safety

import com.lingxi.code.teams.TeamExecutionContract
import com.lingxi.code.teams.TeamMessageFailure
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AutoReplyGrantTest {
    private fun command(automatic: List<String>?, targets: List<String> = emptyList()): JSONObject {
        val payload = JSONObject().put("conversationId", "chat_0001").put("messageId", "message_01")
            .put("changeId", "change_01").put("text", "hello").put("targets", JSONArray(targets))
            .put("attachments", JSONArray(listOf("upload_01")))
        if (automatic != null) payload.put("approvedAutoReplyBotIds", JSONArray(automatic))
        return JSONObject().put("schemaVersion", 1).put("commandId", "command_01")
            .put("teamId", "team_0001").put("generation", 1).put("action", "submit").put("payload", payload)
    }

    @Test fun optionalRecipientListIsUniqueBoundedAndExclusiveOfExplicitTargets() {
        TeamExecutionContract.validate(command(null))
        TeamExecutionContract.validate(command(listOf("sharedbot_01")))
        val invalid = listOf(
            command(listOf("sharedbot_01"), listOf("sharedbot_02")),
            command(listOf("bad/id/value")),
            command(listOf("sharedbot_01", "sharedbot_01")),
            command(List(9) { "sharedbot_0$it" }),
            command(emptyList()),
        )
        for (item in invalid) {
            assertThrows(TeamMessageFailure::class.java) { TeamExecutionContract.validate(item) }
        }
    }
}
