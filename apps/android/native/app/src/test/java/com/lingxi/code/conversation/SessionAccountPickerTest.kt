package com.lingxi.code.conversation

import com.lingxi.code.model.EngineModelCatalog
import com.lingxi.code.settings.ProviderAccountModelAvailability
import com.lingxi.code.settings.ProviderAccountRow
import com.lingxi.code.settings.ProviderAccountsState
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class SessionAccountPickerTest {
    private val account = ProviderAccountRow("opaque-id", "p", "Work", "api_key", "p", true, 1, 9, "ready", null, null)
    private val state = ProviderAccountsState(
        storeScope = "device", configRevision = 18, loaded = true,
        accounts = listOf(account, account.copy(accountId = "other", userPriority = 0)),
        modelAvailability = listOf("v/a", "hidden", "v/b", "v/a", "unavailable").map {
            ProviderAccountModelAvailability("p", "p", it, if (it == "unavailable") emptyList() else listOf("opaque-id"),
                emptyList(), emptyList(), emptyList())
        },
    )
    private val visible = EngineModelCatalog.options(listOf("p/v/a", "p/v/b", "p/unavailable")).map { it.copy(name = "Same") }
    private val rows = accountModelRows(state, "p/v/b", visible, emptyList())

    @Test fun preservesNestedWireIdsDisambiguatesLabelsAndFiltersPerIdentity() {
        val row = rows.single()
        assertEquals("Work (2)", row.label)
        assertEquals(listOf(AccountModel("p/v/b", "v/b"), AccountModel("p/v/a", "v/a")), row.models)
        assertEquals("p/hidden", accountModelRows(state, "p/hidden", visible, emptyList()).single().models.first().reference)
        assertTrue(accountModelRows(state.copy(accounts = listOf(account.copy(enabled = false))), "p/v/b", visible, emptyList()).isEmpty())
    }

    @Test fun meteredRequestBindsRevisionGenerationAndExactModel() {
        val change = ChatAccountChange(rows.single(), rows.single().models.last())
        assertThrows(IllegalArgumentException::class.java) { sessionAccountRequest(state, "p/v/b", null, change, false) }
        val json = JSONObject(sessionAccountRequest(state, "p/v/b", null, change, true))
        assertEquals(18, json.getInt("expectedRevision"))
        assertEquals("p/v/b", json.getString("expectedModel"))
        assertEquals("p/v/a", json.getString("targetModel"))
        assertEquals("device", json.getString("storeScope"))
        assertEquals(9, json.getJSONObject("selection").getJSONObject("pinned").getInt("identityGeneration"))
        assertTrue(json.getBoolean("confirmMetered"))
        assertFalse(json.toString().contains("Work"))
        val replaced = state.copy(accounts = listOf(account.copy(identityGeneration = 10)))
        assertThrows(IllegalArgumentException::class.java) { sessionAccountRequest(replaced, "p/v/b", null, change, true) }
        assertThrows(IllegalArgumentException::class.java) { sessionAccountRequest(state, "p/v/b", null, change.copy(prioritize = true), true) }
    }

    @Test fun automaticSelectionUsesExplicitNullWithoutChangingModel() {
        val request = JSONObject(sessionAccountRequest(state, "p/v/a", null, null, false))
        assertTrue(request.has("selection") && request.isNull("selection"))
        assertEquals("p/v/a", request.getString("targetModel"))
        assertEquals("p/v/a", request.getString("expectedModel"))
        assertEquals("device", request.getString("storeScope"))
        assertFalse(request.getBoolean("confirmMetered"))
    }

    @Test fun subscriptionPriorityOnlyUsesLiveIdentitiesAndDoesNotPin() {
        val model = "openai-chatgpt/v/b"
        val sub = account.copy(providerId = "openai", executionBindingId = "openai-chatgpt", authKind = "oauth")
        val subscriptions = state.copy(accounts = listOf(sub, sub.copy(accountId = "other")),
            modelAvailability = listOf(state.modelAvailability[2].copy(providerId = "openai", executionBindingId = "openai-chatgpt")))
        val row = accountModelRows(subscriptions, model, emptyList(), emptyList()).single()
        val old = JSONObject("""{"storeScope":"device","executionBindingId":"openai-chatgpt","order":[
            {"accountId":"other","identityGeneration":7},{"accountId":"other","identityGeneration":9}]}""")
        val request = JSONObject(sessionAccountRequest(subscriptions, model, old, ChatAccountChange(row, row.models.single(), true), false))
        val selection = request.getJSONObject("selection")
        assertTrue(selection.has("pinned") && selection.isNull("pinned"))
        assertEquals(2, selection.getJSONArray("order").length())
        assertEquals(9, selection.getJSONArray("order").getJSONObject(1).getInt("identityGeneration"))
    }
}
