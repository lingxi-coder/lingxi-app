package com.lingxi.code.settings

import com.lingxi.code.bindings.client.AccountUsageAttributionDto
import com.lingxi.code.bindings.client.AccountUsageRowDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatAccountUsageTest {
    @Test fun onlyCurrentCredentialsContributeAcrossModels() {
        val account = ProviderAccountRow("one", "openai", "Work", "api_key", "openai", true, 1, 2, "ready", null, null)
        val key = AccountUsageAttributionDto("openai", "one", 2uL, "api_key")
        val row = AccountUsageRowDto(key, "model-a", 99uL, 1uL, 2uL, 3uL, 4uL, 5uL, 0uL, 1uL)
        val other = listOf(null, key.copy(providerId = "gemini"), key.copy(accountId = "two"),
            key.copy(identityGeneration = 1uL), key.copy(authKind = "oauth")).map { row.copy(attribution = it) }
        assertNull(account.chatUsage(other))
        assertEquals(ChatAccountUsage(30uL, 198uL), account.chatUsage(other + row + row.copy(model = "model-b")))
    }
}
