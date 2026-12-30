package com.lingxi.code.conversation

import com.lingxi.code.model.EngineModelCatalog
import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import com.lingxi.code.model.SessionRef
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.theme.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue

class SlashCommandPresentationTest {
    @org.junit.Test fun utilitiesUseLatestAssistantTextAndNativeSettingsWithoutChangingTheTranscript() {
        val catalog = listOf(
            ConversationSlashCommand("copy"), ConversationSlashCommand("help"), ConversationSlashCommand("theme"),
            ConversationSlashCommand("config", aliases = listOf("settings")),
            ConversationSlashCommand("plugin", aliases = listOf("plugins", "marketplace")),
            ConversationSlashCommand("private", hidden = true),
        )
        val messages = listOf(Message(Role.Ai, "older"), Message(Role.Ai, "  reply\n"), Message(Role.Ai, "  "),
            Message(Role.Ai, "timer", loopWakeupStreak = 1u), Message(Role.User, "newer"))
        val state = ChatState(SessionRef("current", "Current"), messages, model = EngineModelCatalog.pending, slashCommands = catalog)
        val copied = mutableListOf<String>()
        val routes = mutableListOf<String>()
        val themes = mutableListOf<ThemeMode>()
        val results = mutableListOf<ConversationCommandOutput>()
        fun run(raw: String, current: ChatState = state, fail: Boolean = false): Boolean {
            val command = composerControlCommand(raw, catalog) ?: return false
            return executeComposerUtility(command, raw, current, { it.toString() },
                copy = { if (fail) error("clipboard denied") else copied += it },
                openSettings = { routes += it }, setTheme = { themes += it }, showResult = { results += it })
        }
        assertTrue(run("/copy"))
        assertFalse(results.last().isError)
        assertTrue(run("/copy", state.copy(messages = emptyList())))
        assertTrue(results.last().isError)
        assertTrue(run("/copy", fail = true))
        assertTrue(results.last().isError)
        assertFalse(run("/copy", state.copy(streaming = true)))
        assertFalse(run("/copy", state.copy(sessionTransitioning = true)))
        assertFalse(run("/copy 2"))
        assertTrue(results.last().isError)
        assertEquals(listOf("  reply\n"), copied)
        for (raw in listOf("/config", "/settings", "/theme", "/marketplace")) assertTrue(run(raw))
        assertEquals(listOf(SettingsRoutes.MAIN, SettingsRoutes.MAIN, SettingsRoutes.APPEARANCE, SettingsRoutes.PLUGINS), routes)
        for (mode in listOf("light", "dark", "system")) assertTrue(run("/theme $mode"))
        for (raw in listOf("/theme invalid", "/theme dark\n/hel", "/copy\n  kept \uD800", "/settings\nkey=value",
            "/help\nmore", "/plugins\ninstall example")) {
            val count = results.size
            assertFalse(raw, run(raw))
            assertEquals(count + 1, results.size)
            assertTrue(results.last().isError)
            assertEquals(raw.substringBefore('\n').substringBefore(' '), results.last().command)
        }
        assertEquals(listOf("  reply\n"), copied)
        assertEquals(4, routes.size)
        assertEquals(listOf(ThemeMode.Light, ThemeMode.Dark, ThemeMode.System), themes)
        assertTrue(results.last().isError)
        assertTrue(run("/help"))
        assertTrue(results.last().text.contains("/copy"))
        assertFalse(results.last().text.contains("/private"))
        assertNull(composerControlCommand("/theme (MCP) light", catalog))
        val unregisteredAlias = listOf(ConversationSlashCommand("settings"))
        assertNull(composerControlCommand("/settings", unregisteredAlias))
        assertNull(composerControlCommand("/settings key=value", unregisteredAlias))

        assertFalse(run("/settings", state.copy(slashCommands = catalog + ConversationSlashCommand("settings", source = "project"))))
    }

    @org.junit.Test fun runningTurnDoesNotQueueCommandsAsModelText() {
        val catalog = listOf(ConversationSlashCommand("model"), ConversationSlashCommand("goal"),
            ConversationSlashCommand("audit", aliases = listOf("check"), source = "project"))
        for (raw in listOf("/model", "  /check now", "/goal status", "/audit file")) {
            org.junit.Assert.assertTrue(raw, slashMustWaitForTurn(raw, catalog))
        }
        for (raw in listOf("follow up", "/tmp/a", "/compact", "/side help", "/goal clear", "!/model")) {
            org.junit.Assert.assertFalse(raw, slashMustWaitForTurn(raw, catalog))
        }
        org.junit.Assert.assertTrue(slashMustWaitForTurn("/goal clear",
            catalog + ConversationSlashCommand("goal", source = "project")))
    }

    @org.junit.Test fun liveMenuDeduplicatesAndBoundsResultsWhileRankingSourceLast() {
        val commands = listOf(
            ConversationSlashCommand("apricot"),
            ConversationSlashCommand("ape"),
            ConversationSlashCommand("APE"),
            ConversationSlashCommand("find", description = "ap"),
            ConversationSlashCommand("do", source = "ap"),
            ConversationSlashCommand("trap"),
            ConversationSlashCommand("hidden", source = "ap", hidden = true),
        )
        org.junit.Assert.assertEquals(listOf("ape", "apricot", "trap", "find", "do"),
            slashCommandSuggestions("/AP", commands).map { it.name })
        org.junit.Assert.assertTrue(slashCommandSuggestions("/ap/dir", commands).isEmpty())
        org.junit.Assert.assertNull(slashSuggestionQuery("/" + "x".repeat(129)))
        org.junit.Assert.assertEquals(100, slashCommandSuggestions("/", (0..104).map { ConversationSlashCommand("x$it") }).size)
        org.junit.Assert.assertEquals("Keep this\n  /ape ", completedSlashDraft("Keep this\n  /ap", commands[1]))
    }

    @org.junit.Test fun localControlsRespectRegistryShadowsAndPreserveRuntimeArguments() {
        val catalog = listOf(
            ConversationSlashCommand("model"),
            ConversationSlashCommand("permissions", aliases = listOf("allowed-tools")),
            ConversationSlashCommand("effort"),
            ConversationSlashCommand("fast"),
        )
        org.junit.Assert.assertEquals(ComposerControlCommand.Model, composerControlCommand("/model ", catalog))
        org.junit.Assert.assertEquals(ComposerControlCommand.Effort, composerControlCommand("/effort", catalog))
        org.junit.Assert.assertEquals(ComposerControlCommand.Permissions, composerControlCommand(" /allowed-tools", catalog))
        org.junit.Assert.assertEquals(ComposerControlCommand.FastToggle, composerControlCommand("/fast", catalog))
        org.junit.Assert.assertEquals(ComposerControlCommand.FastOn, composerControlCommand("/fast on", catalog))
        for (raw in listOf("/model vendor/name", "/permissions auto", "/model (MCP)", "/fast nope", "/effort high")) {
            org.junit.Assert.assertNull(raw, composerControlCommand(raw, catalog))
        }
        org.junit.Assert.assertNull(composerControlCommand("/model", catalog + ConversationSlashCommand(
            "shadow", aliases = listOf("model"), source = "project",
        )))
        org.junit.Assert.assertNull(composerControlCommand("/model", emptyList()))
    }

    @org.junit.Test fun exactCommandThenAliasThenPrefixWinsInSuggestions() {
        val catalog = listOf(
            ConversationSlashCommand("review-pr"),
            ConversationSlashCommand("code-review", aliases = listOf("review"), source = "bundled"),
            ConversationSlashCommand("review", source = "project"),
        )
        org.junit.Assert.assertEquals(
            listOf("review", "code-review", "review-pr"),
            slashCommandSuggestions("/review", catalog).map { it.name },
        )
    }

    @org.junit.Test fun goalClearRecognizesOnlyNativeClearAliases() {
        for (alias in listOf("clear", "STOP", "off", "reset", "none", "cancel")) {
            org.junit.Assert.assertTrue(alias, isGoalClearCommand("\uFEFF/goal\u2002$alias\r"))
        }
        for (raw in listOf("/goal", "/goal clear now", "/Goal clear", "/goal\u0085clear")) {
            org.junit.Assert.assertFalse(raw, isGoalClearCommand(raw))
        }
    }

    @org.junit.Test fun commandPlacementAndSuggestionsRespectRuntimeMetadata() {
        org.junit.Assert.assertFalse(slashCommandEchoesRequest("/usage"))
        org.junit.Assert.assertFalse(slashCommandEchoesRequest("/plan open"))
        org.junit.Assert.assertTrue(slashCommandEchoesRequest("/plan Fix the UI"))
        org.junit.Assert.assertTrue(slashCommandEchoesRequest("/fusion compare"))
        org.junit.Assert.assertEquals(SlashMessagePlacement.Temporary, ConversationSlashCommand("recap").messagePlacement())
        org.junit.Assert.assertEquals(SlashMessagePlacement.Conditional, ConversationSlashCommand("status", source = "plugin").messagePlacement())
        val catalog = listOf(ConversationSlashCommand("help"), ConversationSlashCommand("secret", hidden = true))
        org.junit.Assert.assertEquals(listOf("help"), slashCommandSuggestions("/", catalog).map { it.name })
        org.junit.Assert.assertEquals(listOf("secret"), slashCommandSuggestions("/secret", catalog).map { it.name })
        org.junit.Assert.assertTrue(slashCommandSuggestions("/help argument", catalog).isEmpty())
    }
}
