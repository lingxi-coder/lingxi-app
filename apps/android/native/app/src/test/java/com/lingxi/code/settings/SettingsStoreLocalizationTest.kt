package com.lingxi.code.settings

import com.lingxi.code.model.ConnStatus
import com.lingxi.code.model.MCPServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsStoreLocalizationTest {
    @Test fun anEmptyDirectoryDoesNotCreateServers() {
        assertTrue(SettingsStore().state.value.mcpServers.isEmpty())
    }

    @Test fun refreshNeverReusesStaleToolsCredentialsOrEndpoints() {
        val store = SettingsStore()
        val server = MCPServer("mcp", "Team", "https://example.test", 2, ConnStatus.Connected,
            enabled = true, transport = "sse", auth = "oauth")
        store.setMcpServers(listOf(server))
        val empty = server.copy(tools = 0, auth = null, url = "")
        store.setMcpServers(listOf(empty))
        assertEquals(listOf(empty), store.state.value.mcpServers)
        store.setMcpServers(emptyList())
        assertTrue(store.state.value.mcpServers.isEmpty())
    }
}
