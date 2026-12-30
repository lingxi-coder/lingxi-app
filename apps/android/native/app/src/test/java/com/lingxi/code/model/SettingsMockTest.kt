package com.lingxi.code.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsMockTest {
    // --- preset catalogs --------------------------------------------------

    @Test
    fun presetCatalogs_haveExpectedCounts() {
        assertEquals(9, Presets.llm.size)
        assertEquals(5, Presets.search.size)
        assertEquals(4, Presets.fetch.size)
        assertEquals(1, Presets.voice.size)
    }

    @Test
    fun providerKind_mapsToItsPresetCatalog() {
        assertEquals(Presets.llm, ProviderKind.Llm.presets)
        assertEquals(Presets.search, ProviderKind.Search.presets)
        assertEquals(Presets.fetch, ProviderKind.Fetch.presets)
        // id prefixes are distinct (used to mint new provider ids).
        val prefixes = ProviderKind.entries.map { it.idPrefix }
        assertEquals(prefixes.size, prefixes.toSet().size)
    }

    @Test
    fun deepSeekPreset_usesCurrentOfficialEndpointAndModels() {
        val deepSeek = Presets.llm.single { it.id == "deepseek" }

        assertEquals("https://api.deepseek.com", deepSeek.defaultUrl)
        assertEquals(
            listOf("deepseek-flash", "deepseek-v4-pro"),
            deepSeek.models,
        )
    }

    @Test
    fun kimiPreset_usesOfficialEndpointAndCuratedModels() {
        val kimi = Presets.llm.single { it.id == "kimi" }

        assertEquals("https://api.moonshot.cn/v1", kimi.defaultUrl)
        assertEquals(
            listOf("kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3"),
            kimi.models,
        )
    }

    @Test
    fun kimiCodePreset_usesDistinctMembershipEndpointAndModels() {
        val kimiCode = Presets.llm.single { it.id == "kimi-code" }

        assertEquals("https://api.kimi.com/coding/v1", kimiCode.defaultUrl)
        assertEquals(
            listOf("k3.2-flash", "k3.1-pro", "k3.1-pro-highspeed", "k3", "k3-256k"),
            kimiCode.models,
        )
    }

    // --- ConnStatus labels ------------------------------------------------

    @Test
    fun connStatus_labels_matchPrototype() {
        assertEquals("已连接", ConnStatus.Connected.label)
        assertEquals("未验证", ConnStatus.Idle.label)
        assertEquals("检测中…", ConnStatus.Testing.label)
        assertEquals("连接失败", ConnStatus.Error.label)
    }

    // --- NotifConfig derived count ----------------------------------------

    @Test
    fun notifConfig_enabledCount_countsTheFourTypes() {
        // Every type defaults ON: these are local notifications on the device
        // the user is holding, not a remote push that costs a round trip.
        assertEquals(4, NotifConfig().enabledCount)
        assertEquals(
            3,
            NotifConfig(taskCompleteNotifEnabled = false).enabledCount,
        )
    }

    @Test
    fun notifConfig_masterSwitchZeroesTheCount_whateverTheTypesSay() {
        // The rule `enabledCount` actually encodes: with the master switch off
        // the per-type toggles are unreachable, so reporting "4 enabled" next
        // to a disabled feature would be a lie the settings row would render.
        assertEquals(0, NotifConfig(enabled = false).enabledCount)
        assertEquals(
            0,
            NotifConfig(
                enabled = false,
                idlePromptNotifEnabled = true,
                inputNeededNotifEnabled = true,
                taskCompleteNotifEnabled = true,
                scheduledRunNotifEnabled = true,
            ).enabledCount,
        )
    }

    @Test
    fun notifConfig_defaultIdleThresholdIsUpstreams() {
        // Byte-faithful to Claude Code's
        // `DEFAULT_GLOBAL_CONFIG.messageIdleNotifThresholdMs = 60000`.
        assertEquals(60_000L, NotifConfig().messageIdleNotifThresholdMs)
    }
}
