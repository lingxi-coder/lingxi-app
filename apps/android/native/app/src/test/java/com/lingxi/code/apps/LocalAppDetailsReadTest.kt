package com.lingxi.code.apps

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class LocalAppDetailsReadTest {
    @Test fun logRefreshReadsHistoryAndOnlyTheLatestLogOnce() = runBlocking {
        val requests = mutableListOf<String>()
        val history = listOf("previous", "latest").map { AppRun("app", it, 1, "digest", "stopped", null, emptySet()) }
        val (received, text) = readLatestAppLogs("app", { id -> requests += "runs/$id"; history }) { id, run ->
            requests += "logs/$id/$run"
            "line"
        }
        assertEquals(listOf("runs/app", "logs/app/latest"), requests)
        assertSame(history, received)
        assertEquals("line", text)
    }

    @Test fun noHistoryClearsTheOldLogWithoutReadingOne() = runBlocking {
        val (history, text) = readLatestAppLogs("app", { emptyList() }) { _, _ -> error("no log request expected") }
        assertTrue(history.isEmpty())
        assertEquals("", text)
    }

    @Test fun agentRowsKeepDifferentProvidersAndRefreshCapabilities() {
        fun model(provider: String, id: String, enabled: Boolean = true) =
            JSONObject().put("providerId", provider).put("modelId", id).put("canSelect", enabled)
        val entries = JSONArray().put(model("a", "b/c")).put(model("a/b", "c"))
            .put(model("a", "b/c")).put(model("b", "hidden", false))
        repeat(2_000) { entries.put(model("c", it.toString())) }
        val catalog = JSONObject().put("models", entries)
            .put("servers", JSONArray().put(JSONObject().put("id", "server")))
            .put("tools", JSONObject().put("read", true).put("other", true))
        val declared = listOf("read", "read", "write")
        val rows = AgentCatalogRows(catalog, declared)
        assertEquals(2_002, rows.models.size)
        assertEquals(2_002, rows.models.map(::agentModelKey).toSet().size)
        assertEquals(listOf("read"), rows.tools)
        assertEquals("server", rows.servers.single().getString("id"))
        val updated = JSONObject(catalog.toString())
        updated.getJSONObject("tools").put("write", true)
        val refreshed = AgentCatalogRows(updated, declared)
        assertEquals(listOf("read", "write"), refreshed.tools)
        assertEquals(agentModelKey(rows.models.first()), agentModelKey(refreshed.models.first()))
    }
}
