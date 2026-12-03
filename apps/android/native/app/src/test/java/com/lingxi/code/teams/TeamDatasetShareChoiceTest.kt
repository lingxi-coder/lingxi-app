package com.lingxi.code.teams

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TeamDatasetShareChoiceTest {
    @Test fun readsTheAudienceBeforeTheDescriptionFinishes() = runTest {
        val releaseDescription = CompletableDeferred<Unit>()
        val calls = mutableSetOf<String>()
        val destination = JSONObject().put("team", "team").put("conversation", "channel")
        val selection = async {
            loadDatasetShareChoice("shared", destination) { dataset, command ->
                assertEquals("shared", dataset)
                when (val action = command.getString("action").also(calls::add)) {
                    "describe" -> {
                        releaseDescription.await()
                        JSONObject("""{"schema":{"properties":{"z":{},"a":{}}},"mode":"live"}""")
                    }
                    "audience" -> {
                        assertEquals(destination, command.getJSONObject("destination"))
                        JSONObject("""{"audienceDigest":"current","audience":{"b":2,"a":3}}""")
                    }
                    else -> error("Unexpected read $action")
                }
            }
        }
        runCurrent()
        val started = calls.toSet()
        releaseDescription.complete(Unit)
        val choice = selection.await()
        assertEquals(setOf("audience", "describe"), started)
        assertEquals(listOf("a", "z"), choice.fields)
        assertEquals(listOf("a", "b"), choice.people)
        assertEquals("current", choice.digest)
        assertTrue(choice.live)
    }
}
