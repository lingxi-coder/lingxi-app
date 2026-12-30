package com.lingxi.code.settings

import com.lingxi.code.conversation.ConversationSource
import com.lingxi.code.model.ConnStatus
import com.lingxi.code.model.GenericProvider
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ProviderSetupTest {
    private val log = mutableListOf<String>()
    private val directory = Directory()

    private fun provider(id: String, preset: String, url: String, builtIn: Boolean) = GenericProvider(
        id = id, preset = preset, name = if (builtIn) preset else "", url = url, key = "", model = "model",
        status = ConnStatus.Idle, enabled = true, catalogBaseUrl = url.takeIf { builtIn },
    )
    private val deepseek = provider("llm_1", "deepseek", "https://api.deepseek.com", builtIn = true)
    private val custom = provider("llm_2", "custom", "https://llm.example.com/v1", builtIn = false)

    private suspend fun store() = SettingsStore().apply { providerAccounts.bindSource(Source()); providerAccounts.refresh() }

    private suspend fun ProviderSetup.run(store: SettingsStore, row: GenericProvider, key: String = "sk", accept: Boolean = true) =
        connect(store, row, key, reconnect = { log += "reconnect"; accept && store.applyLlmConfiguration { true } }, onDeviceCode = {})

    @Test fun presetSavesTheKeyBeforeTheProvider() = runTest {
        val store = store()
        assertEquals(ProviderSetupResult.Done, ProviderSetup().run(store, deepseek, " sk-test\n"))
        assertEquals(listOf("add:sk-test", "reconnect"), log)
        assertEquals("deepseek", directory.accounts.single().getString("executionBindingId"))
        assertTrue(store.state.value.llmProviders.single().isDefault)
        assertTrue(store.state.value.pendingLlmProviderChanges.isEmpty())
    }

    @Test fun rejectedPresetKeyLeavesNoProviderBehind() = runTest {
        val store = store()
        val setup = ProviderSetup()
        directory.failNextAdd = true
        assertTrue(setup.run(store, deepseek) is ProviderSetupResult.Failed)
        assertTrue(store.state.value.llmProviders.isEmpty())
        assertEquals(ProviderSetupResult.Done, setup.run(store, deepseek))
        assertEquals(1, store.state.value.llmProviders.size)
        assertEquals(1, directory.accounts.size)
    }

    @Test fun customEndpointIsLoadedBeforeItsKeyIsSaved() = runTest {
        val store = store()
        val setup = ProviderSetup()
        directory.failNextAdd = true
        suspend fun attempt() = setup.connect(store, custom, "sk", reconnect = {
            log += "reconnect"
            store.applyLlmConfiguration { true }
            store.providerAccounts.bindSource(Source())
            backgroundScope.launch { store.providerAccounts.refresh() }
            true
        }, onDeviceCode = {})
        assertTrue(attempt() is ProviderSetupResult.Failed)
        assertEquals(listOf("reconnect", "add:sk"), log)
        assertEquals("llm.example.com", store.state.value.llmProviders.single().name)
        assertEquals(ProviderSetupResult.Done, attempt())
        assertEquals("an unchanged endpoint is not reloaded", listOf("reconnect", "add:sk", "add:sk"), log)
        assertEquals("llm_2", directory.accounts.single().getString("executionBindingId"))
    }

    @Test fun busyAndSlowEnginesAreReportedAndRetried() = runTest {
        val store = store()
        val setup = ProviderSetup(readyTimeoutMs = 1_000)
        assertEquals(ProviderSetupResult.Busy, setup.run(store, custom, accept = false))
        assertEquals(ProviderSetupResult.NotReady, setup.run(store, custom))
        assertTrue(directory.accounts.isEmpty())
        // A preset is still saved while a conversation runs; it waits to be applied.
        assertEquals(ProviderSetupResult.Done, ProviderSetup().run(store, deepseek, accept = false))
        assertTrue(deepseek.id in store.state.value.pendingLlmProviderChanges)
    }

    @Test fun anotherKeyForASavedPresetDoesNotReloadTheEngine() = runTest {
        val store = store()
        ProviderSetup().run(store, deepseek)
        log.clear()
        val existing = store.state.value.llmProviders.configuredPreset("deepseek")!!
        assertEquals(ProviderSetupResult.Done, ProviderSetup().run(store, existing, "second"))
        assertEquals(listOf("add:second"), log)
        assertEquals(1, store.state.value.llmProviders.size)
        assertEquals(2, directory.accounts.size)
    }

    @Test fun abandonedSignInRemovesItsAccount() = runTest {
        val store = store()
        val chatgpt = provider("llm_3", "openai-chatgpt", "https://chatgpt.com/backend-api/codex", builtIn = true)
        val codes = mutableListOf<ProviderDeviceAuthorization?>()
        val job = launch {
            ProviderSetup().connect(store, chatgpt, "", reconnect = { log += "reconnect"; true }, onDeviceCode = { codes += it })
        }
        runCurrent()
        assertEquals("ABCD", codes.single()?.userCode)
        job.cancelAndJoin()
        assertEquals(null, codes.last())
        assertTrue(directory.accounts.isEmpty())
        assertTrue(store.state.value.llmProviders.isEmpty())
        assertEquals(listOf("add:null", "begin_oauth", "cancel_oauth", "remove"), log)
    }

    @Test fun submitNeedsAKeyAndCustomEndpointsNeedAnAddressAndModel() {
        assertFalse(providerSetupReady(deepseek, " "))
        assertTrue(providerSetupReady(deepseek, "sk"))
        assertTrue(providerSetupReady(custom, "sk"))
        assertFalse(providerSetupReady(custom.copy(url = "llm.example.com"), "sk"))
        assertFalse(providerSetupReady(custom.copy(model = ""), "sk"))
        assertTrue(providerSetupReady(deepseek.copy(preset = "openai-chatgpt"), ""))
    }

    private class Directory {
        val accounts = mutableListOf<JSONObject>()
        var revision = 1L
        var failNextAdd = false
    }

    private inner class Source : ConversationSource {
        override val supportsProviderAccountOAuth: Boolean get() = true
        override suspend fun providerAccountsSnapshot(): String = JSONObject().put("storeScope", "scope")
            .put("configRevision", directory.revision).put("accounts", JSONArray(directory.accounts)).toString()
        override suspend fun providerAccountCommand(requestJson: String, credential: String?): String {
            val request = JSONObject(requestJson)
            val action = request.getString("action")
            log += if (action == "add") "add:$credential" else action
            when (action) {
                "add" -> {
                    if (directory.failNextAdd) { directory.failNextAdd = false; error("rejected") }
                    directory.revision++
                    directory.accounts += JSONObject(requestJson).put("enabled", true).put("userPriority", 0)
                        .put("identityGeneration", 1).put("credentialRef", JSONObject().put("storeScope", "scope"))
                }
                "remove" -> { directory.revision++; directory.accounts.removeAll { it.getString("accountId") == request.getString("accountId") } }
                "begin_oauth" -> return JSONObject().put("mode", "device_code").put("flow_id", "flow")
                    .put("account_id", request.getString("accountId")).put("verification_url", "https://auth.openai.com/codex/device")
                    .put("user_code", "ABCD").put("interval_seconds", 5).put("expires_in_seconds", 900).toString()
            }
            return providerAccountsSnapshot()
        }
    }
}
