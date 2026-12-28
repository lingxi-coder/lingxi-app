package com.lingxi.code.settings

import com.lingxi.code.model.ConnStatus
import com.lingxi.code.model.LlmProviderCatalogEntry
import com.lingxi.code.model.CatalogModelDetails
import com.lingxi.code.model.ModelMetadata
import com.lingxi.code.model.GenericProvider
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProviderProfileMappingTest {
    private fun model(row: GenericProvider): JSONObject {
        val config = ProviderSettingsRepository.buildEngineLaunchConfig(listOf(row))
        return JSONObject(config.providerProfilesJson).getJSONObject(row.id)
            .getJSONArray("models").getJSONObject(0)
    }

    @Test
    fun customVisionRoundTripsForExactRequestIdsWithoutOverridingOtherCapabilities() {
        val row = provider(preset = "custom", url = "http://127.0.0.1:18891/v1").copy(
            model = "vendor/cu-vision",
            contextWindows = mapOf("vendor/cu-vision" to 128_000),
            visionModels = setOf("vendor/cu-vision", "other/image"),
        )
        val saved = ProviderSettingsRepository.encodeProvidersJson(listOf(row))
        val restored = ProviderSettingsRepository.decodeProvidersJson(saved).single()
        assertEquals(row.visionModels, restored.visionModels)
        val selected = model(restored)
        val capabilities = selected.getJSONObject("capabilities")
        assertTrue(capabilities.getBoolean("vision"))
        assertEquals(1, capabilities.length())
        assertEquals(128_000, selected.getJSONObject("metadata").getInt("contextWindowTokens"))
        assertTrue(model(restored.copy(model = "other/image")).getJSONObject("capabilities").getBoolean("vision"))
        assertFalse(model(restored.copy(model = "other/cu-vision")).has("capabilities"))
        assertFalse(model(restored.copy(model = "vendor/CU-VISION")).has("capabilities"))
        assertFalse(model(restored.copy(visionModels = emptySet())).has("capabilities"))
    }

    @Test
    fun oldAndMalformedProviderSettingsDoNotGrantImageInput() {
        val row = provider(preset = "custom", url = "https://gateway.example/v1").copy(model = "7")
        val saved = ProviderSettingsRepository.encodeProvidersJson(listOf(row))
        assertFalse(saved.contains("visionModels"))
        val old = ProviderSettingsRepository.decodeProvidersJson(saved).single()
        assertTrue(old.visionModels.isEmpty())
        assertFalse(model(old).has("capabilities"))
        val invalid = org.json.JSONArray(saved)
        invalid.getJSONObject(0).put("visionModels", org.json.JSONArray("""[7,null,false,"","  "]"""))
        val restored = ProviderSettingsRepository.decodeProvidersJson(invalid.toString()).single()
        assertTrue(restored.visionModels.isEmpty())
        assertFalse(model(restored).has("capabilities"))
    }

    @Test
    fun customVisionOverrideDoesNotShadowBuiltInCatalogProfile() {
        val row = provider(preset = "openai", url = "https://api.openai.com/v1/").copy(
            visionModels = setOf("model"),
        )
        val saved = ProviderSettingsRepository.encodeProvidersJson(listOf(row))
        val restored = ProviderSettingsRepository.decodeProvidersJson(saved).single()
        val catalog = ProviderSettingsRepository.buildEngineLaunchConfig(listOf(restored))
        assertEquals("openai/model", catalog.defaultModel)
        assertEquals(0, JSONObject(catalog.providerProfilesJson).length())
        val custom = restored.copy(url = "https://gateway.example/v1")
        assertTrue(model(custom).getJSONObject("capabilities").getBoolean("vision"))
    }

    @Test
    fun customContextWindowIsScopedToExactRequestModel() {
        val profile = provider(preset = "custom", url = "http://127.0.0.1:8790/v1").copy(
            model = "test/model",
            contextWindows = mapOf("test/model" to 128_000),
        )
        val saved = ProviderSettingsRepository.encodeProvidersJson(listOf(profile))
        val restored = ProviderSettingsRepository.decodeProvidersJson(saved).single()
        assertEquals(128_000, model(restored).getJSONObject("metadata").getInt("contextWindowTokens"))
        assertFalse(model(restored.copy(model = "other/model")).has("metadata"))
        assertFalse(model(restored.copy(contextWindows = mapOf("test/model" to 0))).has("metadata"))
    }

    @Test
    fun catalogEndpoint_usesStableBuiltInExecutionBinding() {
        val provider = provider(
            preset = "openai",
            url = "https://api.openai.com/v1",
        ).copy(catalogBaseUrl = "https://api.openai.com/v1")

        assertEquals("openai", ProviderSettingsRepository.profileNameFor(provider))
    }

    @Test
    fun kimiCatalogEndpoint_usesStableBuiltInExecutionBinding() {
        val provider = provider(
            preset = "kimi",
            url = "https://api.moonshot.cn/v1",
        ).copy(catalogBaseUrl = "https://api.moonshot.cn/v1")

        assertEquals("kimi", ProviderSettingsRepository.profileNameFor(provider))
    }

    @Test
    fun kimiCodeCatalogEndpoint_isSeparateFromOpenPlatform() {
        val provider = provider(
            preset = "kimi-code",
            url = "https://api.kimi.com/coding/v1",
        ).copy(catalogBaseUrl = "https://api.kimi.com/coding/v1")

        assertEquals("kimi-code", ProviderSettingsRepository.profileNameFor(provider))
    }

    @Test
    fun customEndpoint_usesPersistedRowIdSoAccountsDoNotCollide() {
        val provider = provider(
            id = "l_custom_42",
            preset = "openai",
            url = "https://gateway.example/v1",
        )

        assertEquals("l_custom_42", ProviderSettingsRepository.profileNameFor(provider))
    }

    @Test
    fun qwen_isRoutedAsARealUserProfile() {
        val provider = provider(
            id = "l_qwen",
            preset = "qwen",
            url = "https://dashscope.aliyuncs.com/v1",
        )

        assertEquals("l_qwen", ProviderSettingsRepository.profileNameFor(provider))
    }

    @Test
    fun engineLaunchConfig_keepsEnabledProfilesIndependentOfCredentialPresence() {
        val enabled = provider(
            id = "l_openai",
            preset = "openai",
            url = "https://api.openai.com/v1",
        ).copy(catalogBaseUrl = "https://api.openai.com/v1")
        val disabled = provider(
            id = "l_deepseek",
            preset = "deepseek",
            url = "https://api.deepseek.com",
        ).copy(enabled = false, catalogBaseUrl = "https://api.deepseek.com")
        val missingCredential = provider(
            id = "l_anthropic",
            preset = "anthropic",
            url = "https://api.anthropic.com",
        ).copy(credentialConfigured = false, catalogBaseUrl = "https://api.anthropic.com")

        val allowlist = ProviderSettingsRepository.mobileEnabledProfileNames(
            listOf(enabled, disabled, missingCredential),
        )

        assertTrue("configured enabled builtin is retained", "openai" in allowlist)
        assertFalse("disabled builtin is excluded", "deepseek" in allowlist)
        assertTrue("enabled provider accepts a credential injected after boot", "anthropic" in allowlist)
    }

    @Test
    fun engineLaunchConfig_emptySavedList_emitsExplicitEmptyAllowlist() {
        assertEquals(
            """{"mobileEnabledProfiles":[]}""",
            ProviderSettingsRepository.buildMobileRoutingJson(emptyList()),
        )
    }

    @Test
    fun engineLaunchConfig_enabledProfiles_emitsValidQuotedJsonValues() {
        assertEquals(
            """{"mobileEnabledProfiles":["deepseek","openai"]}""",
            ProviderSettingsRepository.buildMobileRoutingJson(listOf("deepseek", "openai")),
        )
    }

    @Test
    fun engineLaunchConfig_defaultsVisionDelegationEnabled() {
        val config = ProviderSettingsRepository.buildEngineLaunchConfig(
            savedProviders = listOf(
                provider(
                    id = "l_openai",
                    preset = "openai",
                    url = "https://api.openai.com/v1",
                ),
            ),
        )

        assertTrue(config.visionDelegationEnabled)
    }

    @Test
    fun engineLaunchConfig_propagatesDisabledVisionDelegation() {
        val config = ProviderSettingsRepository.buildEngineLaunchConfig(
            savedProviders = listOf(
                provider(
                    id = "l_openai",
                    preset = "openai",
                    url = "https://api.openai.com/v1",
                ),
            ),
            visionDelegationEnabled = false,
        )

        assertFalse(config.visionDelegationEnabled)
    }

    @Test
    fun newProvider_prefersBuiltinCatalogModelOverStalePresetOrder() {
        val provider = ProviderSettingsRepository.newProvider(
            kind = com.lingxi.code.model.ProviderKind.Llm,
            preset = com.lingxi.code.model.Presets.llm.first { it.id == "openai" },
            catalogEntries = listOf(
                LlmProviderCatalogEntry(
                    profileId = "openai",
                    displayName = "OpenAI",
                    baseUrl = "https://api.openai.com/v1",
                    protocol = "responses",
                    auth = "apiKey",
                    credentialEnv = "OPENAI_API_KEY",
                    modelIds = listOf("gpt-5.6-luna"),
                    modelDetails = listOf(
                        CatalogModelDetails(
                            reference = "openai/gpt-5.6-luna",
                            providerId = "openai",
                            providerLabel = "OpenAI",
                            displayName = "GPT-5.6 Luna",
                            modelId = "gpt-5.6-luna",
                            description = null,
                            family = null,
                            status = null,
                            releaseDate = null,
                            lastUpdated = null,
                            knowledgeCutoff = null,
                            inputModalities = emptyList(),
                            outputModalities = emptyList(),
                            contextWindowTokens = null,
                            maxInputTokens = null,
                            maxOutputTokens = null,
                            openWeights = null,
                            attachments = null,
                            temperatureControl = null,
                            pricing = null,
                            capabilities = emptyList(),
                            reasoningOptions = emptyList(),
                            reasoningEditable = true,
                            reasoningForced = false,
                            reasoningDefault = null,
                            metadata = ModelMetadata(displayName = "GPT-5.6 Luna"),
                        ),
                    ),
                ),
            ),
        )

        assertEquals("gpt-5.6-luna", provider.model)
    }

    @Test
    fun newProvider_withoutSharedCatalogLeavesLlmModelBlank() {
        val provider = ProviderSettingsRepository.newProvider(
            kind = com.lingxi.code.model.ProviderKind.Llm,
            preset = com.lingxi.code.model.Presets.llm.first { it.id == "openai" },
            catalogEntries = emptyList(),
        )

        assertEquals("", provider.model)
    }

    @Test
    fun providerProfileCodec_missingVisibilityFieldsDecodesToShowAll() {
        val decoded = ProviderSettingsRepository.decodeProvidersJson(
            """
            [{"id":"l_openai","preset":"openai","name":"OpenAI","url":"https://api.openai.com/v1","model":"gpt-5.6-sol","enabled":true,"isDefault":false}]
            """.trimIndent(),
        )

        assertEquals(1, decoded.size)
        assertTrue(decoded.single().showInModelPicker)
        assertEquals(null, decoded.single().visibleModelIds)
    }

    @Test
    fun providerProfileCodec_explicitEmptyVisibleModelIdsRoundTrips() {
        val encoded = ProviderSettingsRepository.encodeProvidersJson(
            listOf(
                provider(
                    id = "l_openai",
                    preset = "openai",
                    url = "https://api.openai.com/v1",
                ).copy(
                    showInModelPicker = true,
                    visibleModelIds = emptyList(),
                ),
            ),
        )

        val decoded = ProviderSettingsRepository.decodeProvidersJson(encoded).single()
        assertTrue(decoded.showInModelPicker)
        assertEquals(emptyList<String>(), decoded.visibleModelIds)
    }

    @Test
    fun providerProfileCodec_masterOffRoundTripsPreservingAllowlist() {
        val encoded = ProviderSettingsRepository.encodeProvidersJson(
            listOf(
                provider(
                    id = "l_openai",
                    preset = "openai",
                    url = "https://api.openai.com/v1",
                ).copy(
                    showInModelPicker = false,
                    visibleModelIds = listOf("gpt-5.6-sol"),
                ),
            ),
        )

        val decoded = ProviderSettingsRepository.decodeProvidersJson(encoded).single()
        assertFalse(decoded.showInModelPicker)
        assertEquals(listOf("gpt-5.6-sol"), decoded.visibleModelIds)
    }

    private fun provider(
        id: String = "l_provider",
        preset: String,
        url: String,
    ) = GenericProvider(
        id = id,
        preset = preset,
        name = preset,
        url = url,
        key = "",
        model = "model",
        status = ConnStatus.Idle,
        enabled = true,
        credentialConfigured = true,
        catalogBaseUrl = when (preset) {
            "openai" -> "https://api.openai.com/v1"
            "anthropic" -> "https://api.anthropic.com"
            "deepseek" -> "https://api.deepseek.com"
            "kimi" -> "https://api.moonshot.cn/v1"
            "kimi-code" -> "https://api.kimi.com/coding/v1"
            else -> null
        },
    )
}
