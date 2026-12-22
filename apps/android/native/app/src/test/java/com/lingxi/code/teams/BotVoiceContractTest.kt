package com.lingxi.code.teams

import java.io.File
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BotVoiceContractTest {
    @Test fun replyVectors() {
        val path = "packages/teams/contracts/bot-voice-vectors.json"
        val root = generateSequence(File(System.getProperty("user.dir"))) { it.parentFile }.first { File(it, path).exists() }
        val rows = JSONArray(File(root, path).readText())
        assertTrue(rows.length() > 0)
        repeat(rows.length()) { i ->
            val row = rows.getJSONObject(i)
            val delivery = BotVoiceDelivery.resolve(row.getInt("version"), row.getString("reply"),
                row.getString("input"), row.getString("state"), row.getBoolean("available"))
            assertEquals(row.toString(), row.getString("expected"), delivery.name.lowercase())
        }
    }
}
