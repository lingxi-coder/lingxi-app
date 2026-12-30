package com.lingxi.code.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsGroupsTest {

    private val all = settingsGroupEntries(computerUseAvailable = true)

    @Test
    fun `pending message search opens tools and agent settings`() {
        for (term in listOf("Now", "Next", "Later", "待发送消息", "pendingMessagePriority")) {
            assertTrue(search(term).any { it.route == SettingsRoutes.TOOLS_AGENT })
            assertTrue(searchDesktopSettings(term).any { it.route == SettingsRoutes.TOOLS_AGENT })
        }
    }

    @Test
    fun `the groups keep the designed order and each lists pages`() {
        assertEquals(
            listOf("models", "voice", "connect", "modes", "phone", "general", "data", "about"),
            SettingsGroup.entries.map { it.key },
        )
        SettingsGroup.entries.forEach { group ->
            assertTrue("${group.key} is empty", all.any { it.group == group })
        }
    }

    @Test
    fun `models voice and connect open their page directly, the rest list pages`() {
        assertEquals("settings/providers/Llm", SettingsGroup.Models.directRoute)
        assertEquals(SettingsRoutes.VOICE, SettingsGroup.Voice.directRoute)
        assertEquals(SettingsRoutes.CONNECT, SettingsGroup.Connect.directRoute)
        for (key in connectChannels(checkNotNull(javaClass.getResourceAsStream("/channels.json"))
            .bufferedReader().use { it.readText() }).map { it.label }) {
            assertTrue(key, search(key).any { it.route == SettingsRoutes.CONNECT })
            assertTrue(key, searchDesktopSettings(key).any { it.route == SettingsRoutes.CONNECT })
        }
        SettingsGroup.entries
            .filter { it !in setOf(SettingsGroup.Models, SettingsGroup.Voice, SettingsGroup.Connect) }
            .forEach { assertNull("${it.key} should list pages", it.directRoute) }
    }

    @Test
    fun `connect settings links reach the Connect page`() {
        for (url in listOf("lingxi://settings/im-channels", "https://lingxios.net/open/settings/im-channels")) {
            val link = checkNotNull(com.lingxi.code.navigation.DeepLink.parse(url))
            assertEquals(SettingsRoutes.CONNECT, SettingsRoutes.fromDeepLink(link.route.substringAfter('/')))
        }
        assertNull(SettingsRoutes.fromDeepLink("not-a-page"))
    }

    @Test
    fun `voice is no longer a models page`() {
        val voice = all.single { it.route == SettingsRoutes.VOICE }
        assertEquals(SettingsGroup.Voice, voice.group)
    }

    @Test
    fun `a page lives in exactly one group`() {
        val routes = all.map { it.route }
        assertEquals(routes.size, routes.toSet().size)
    }

    @Test
    fun `every page reachable from the old compact home is still reachable`() {
        // The desktop list used to be the home; only the General hub is retired.
        val reachable = all.map { it.route }.toSet() + SettingsRoutes.ACCOUNT
        val missing = desktopSettingsEntries.map { it.route }
            .filter { it != SettingsRoutes.GENERAL && it !in reachable }
        assertEquals(emptyList<String>(), missing)
    }

    @Test
    fun `scheduled tasks and placeholder pages are not settings pages`() {
        // Scheduling is a section of its own, so no settings route names it.
        val routes = all.map { it.route } + desktopSettingsEntries.map { it.route }
        assertFalse(routes.any { it.startsWith("settings/cron") })
        assertEquals(SettingsRoutes.ENGINE_SKILLS, SettingsRoutes.fromDeepLink("skills"))
        assertTrue(SettingsRoutes.ENGINE_SKILLS in routes)
        assertFalse(SettingsRoutes.FUSION in routes)
        assertFalse(SettingsRoutes.DREAM in routes)
    }

    @Test
    fun `computer use is listed only where the device offers it`() {
        assertTrue(SettingsRoutes.COMPUTER_USE in settingsGroupEntries(true).map { it.route })
        assertFalse(SettingsRoutes.COMPUTER_USE in settingsGroupEntries(false).map { it.route })
        for (query in listOf("android_use", "accessibility", "无障碍", "手机控制", "应用控制", "アプリ操作", "앱 제어")) {
            assertTrue(query, search(query).any { it.route == SettingsRoutes.COMPUTER_USE })
            assertTrue(query, searchDesktopSettings(query, true).any { it.route == SettingsRoutes.COMPUTER_USE })
            assertFalse(query, searchDesktopSettings(query, false).any { it.route == SettingsRoutes.COMPUTER_USE })
        }
        assertFalse(searchDesktopSettings("", false).any { it.route == SettingsRoutes.COMPUTER_USE })
        assertTrue(searchDesktopSettings("Browser", false).any { it.route == SettingsRoutes.BROWSER })
    }

    @Test
    fun `browser settings remain discoverable when native control is unavailable`() {
        assertTrue(SettingsRoutes.BROWSER in settingsGroupEntries(false).map { it.route })
        for (query in listOf("browser", "chrome", "chromium", "firefox", "brave", "浏览器")) {
            assertTrue(query, search(query).any { it.route == SettingsRoutes.BROWSER })
        }
    }

    private fun search(query: String) = searchSettingsEntries(
        entries = all,
        query = query,
        labelOf = { "L:" + it.title },
        groupLabelOf = { "G:" + it.key },
    )

    @Test
    fun `a blank query keeps every page`() {
        assertEquals(all, search(""))
        assertEquals(all, search("   "))
    }

    @Test
    fun `search matches titles, search keys and the group name`() {
        assertEquals(listOf(SettingsRoutes.CUSTOM_PROVIDERS), search(" routing ").map { it.route })
        assertEquals(listOf(SettingsRoutes.APPEARANCE), search("dark").map { it.route })
        assertEquals(listOf(SettingsRoutes.DIAGNOSTICS), search("settings.json").map { it.route })
        assertEquals(
            all.filter { it.group == SettingsGroup.General },
            searchSettingsEntries(all, "通用", { it.title }, { if (it == SettingsGroup.General) "通用" else "-" }),
        )
        assertTrue(search("no-such-setting").isEmpty())
    }

    @Test
    fun `search also matches the localized label`() {
        val hits = searchSettingsEntries(
            entries = all,
            query = "外观",
            labelOf = { if (it.route == SettingsRoutes.APPEARANCE) "外观" else it.title },
            groupLabelOf = { "-" },
        )
        assertEquals(listOf(SettingsRoutes.APPEARANCE), hits.map { it.route })
    }

    @Test
    fun `group routes round trip and unknown keys resolve to nothing`() {
        SettingsGroup.entries.forEach { group ->
            assertEquals("settings/group/${group.key}", SettingsRoutes.group(group.key))
            assertEquals(group, SettingsGroup.fromKey(group.key))
        }
        assertNull(SettingsGroup.fromKey("missing"))
        assertNull(SettingsGroup.fromKey(null))
    }
}
