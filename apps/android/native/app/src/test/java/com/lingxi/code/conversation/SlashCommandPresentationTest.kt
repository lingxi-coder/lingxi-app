package com.lingxi.code.conversation

class SlashCommandPresentationTest {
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
