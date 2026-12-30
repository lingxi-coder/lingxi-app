package com.lingxi.code.conversation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LocalAppCardTest {
    @Test fun publishedSummarySurvivesObjectAndEncodedStringWithoutTreatingOtherResultsAsPublishes() {
        val result = """{"action":"publish","id":"a0123456789abcdef0123456789abcdef","revision":2,"name":"Timer","summary":"  Reading garden  "}"""
        val expected = PublishedLocalApp("a0123456789abcdef0123456789abcdef", "Timer", 2, "Reading garden")
        for (json in listOf(result, org.json.JSONObject.quote(result))) {
            assertEquals(expected, parseLocalAppResult("LocalApp", json))
        }
        for (invalid in listOf(result.replace("publish", "start"), result.replace("action", "unknown"),
            result.replace(":2,", ":true,"), result.replace(":2,", ":2.7,"))) {
            assertNull(parseLocalAppResult("LocalApp", invalid))
        }
    }

    @Test fun laterToolCannotHideAPublishedAppOrCodeRequirement() {
        val published = PublishedLocalApp("a0123456789abcdef0123456789abcdef", "Timer", 1, "Focus")
        val calls = listOf(
            AgentToolRunState("publish", "LocalApp", status = AgentToolStatus.Completed, localApp = published),
            AgentToolRunState("refused", "local_app", status = AgentToolStatus.Failed,
                display = ToolResultDisplayUi(body = "Error:local_app_development_requires_code")),
            AgentToolRunState("start", "LocalApp"),
        )
        val state = ChatState(com.lingxi.code.model.SessionRef("s", "Session"), emptyList(),
            model = com.lingxi.code.model.EngineModelCatalog.pending, streaming = true, agentRun = AgentRunState(1, tools = calls))
        val rows = buildChatRenderItems(state).filterIsInstance<ChatRenderItem.Tools>()
        assertEquals(listOf("publish", "refused"), rows.map { it.calls.single().id })
        assertEquals(published, rows.first().calls.single().localApp)
        assertNull(toolGroupingKey(rows.last().calls.single()))
        val revised = published.copy(revision = 2, summary = "Updated")
        assertEquals(listOf(revised), latestPublishedApps(listOf(
            calls[0].toToolCall(), calls[0].toToolCall().copy(localApp = revised),
            calls[0].toToolCall().copy(localApp = revised.copy(revision = 3), status = AgentToolStatus.Failed))))
    }

    @Test
    fun aPublishResultIsTheCard() {
        assertEquals(
            PublishedLocalApp("a0123456789abcdef0123456789abcdef", "喝水记录", 2),
            parseLocalAppResult(
                "LocalApp",
                """{"action":"publish","id":"a0123456789abcdef0123456789abcdef","revision":2,"name":"喝水记录","warnings":[]}""",
            ),
        )
    }

    @Test
    fun listReadOtherToolsAndMalformedResultsHaveNoCard() {
        assertNull(parseLocalAppResult("LocalApp", """{"action":"list","apps":[]}"""))
        assertNull(parseLocalAppResult("LocalApp", """{"action":"read","id":"a1","name":"T","revision":1,"bytes":9}"""))
        assertNull(parseLocalAppResult("Visualization", """{"action":"publish","id":"a1","revision":1,"name":"T"}"""))
        assertNull(parseLocalAppResult("LocalApp", """{"action":"publish","id":"../x","revision":1,"name":"T"}"""))
        assertNull(parseLocalAppResult("LocalApp", """{"action":"publish","id":"a1","revision":0,"name":"T"}"""))
        assertNull(parseLocalAppResult("LocalApp", """{"action":"publish","id":"a1","revision":1,"name":" "}"""))
        assertNull(parseLocalAppResult("LocalApp", "Published \"T\" as local app a1"))
    }

    @Test
    fun legacyPublishIsAnArchiveRatherThanAnExecutableV2Card() {
        assertNull(parseLocalAppResult("LocalApp", """{"action":"publish","id":"a1","revision":1,"name":"Old app"}"""))
    }

    @Test
    fun theCardSurvivesRunToTranscriptProjection() {
        val app = PublishedLocalApp("a0123456789abcdef0123456789abcdef", "Timer", 1)
        assertEquals(
            app,
            AgentToolRunState(id = "t", tool = "LocalApp", status = AgentToolStatus.Completed, localApp = app)
                .toToolCall()
                .localApp,
        )
    }
}
