package com.lingxi.code.bots

import androidx.activity.ComponentActivity
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.project.BotPrivateSkill
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.BotVoice
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectSessionSummary
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.model.SessionMode
import com.lingxi.code.settings.RadioOption
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PersonalBotLibraryUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    @After fun finish() = finishComposeFixture(compose.activity)

    @Test fun accessDraftNormalizesDomainsAndCommitsOnlyOnDone() {
        var saved: com.lingxi.code.project.BotAccess? = null
        val initial = com.lingxi.code.project.BotAccess()
        compose.setContent { LingXiTheme { BotAccessEditor(initial, {}, installedApps = { emptyMap() }) { saved = it } } }
        val entry = compose.onNodeWithTag("bots.scope.domain")
        val add = compose.onNodeWithText(compose.activity.getString(com.lingxi.code.R.string.bot_scope_add))
        entry.performTextInput("https://bad.test")
        add.assertIsNotEnabled()
        entry.performTextReplacement("*.Docs.Example")
        add.performClick()
        compose.onNodeWithText("*.docs.example").assertExists()
        assertEquals(null, saved)
        compose.onNodeWithText(compose.activity.getString(com.lingxi.code.R.string.common_done)).performClick()
        assertEquals(initial.copy(domains = listOf("*.docs.example")), saved)
    }

    @Test fun replacingAnInstalledAppVersionRequiresExplicitSelection() {
        if (!com.lingxi.code.distribution.localApps) return
        val old = com.lingxi.code.project.BotAppGrant("app.notes", 2)
        val next = old.copy(revision = 3)
        val initial = com.lingxi.code.project.BotAccess(localApps = listOf(old))
        var saved: com.lingxi.code.project.BotAccess? = null
        compose.setContent { LingXiTheme {
            BotAccessEditor(initial, {}, installedApps = { mapOf(next to "Notes") }) { saved = it }
        } }
        compose.onNodeWithText("app.notes · v2").assertIsOn()
        compose.onNodeWithText("Notes · app.notes · v3").assertIsOff().performClick()
        compose.onNodeWithText("app.notes · v2").assertDoesNotExist()
        compose.onNodeWithText(compose.activity.getString(com.lingxi.code.R.string.common_done)).performClick()
        assertEquals(listOf(next), saved?.localApps)
    }

    @Test fun bulkSkillApprovalHonorsTheSearchAndNeverAddsPrivateOrMarketCommands() {
        val selection = mutableStateOf<List<String>?>(listOf("offline"))
        val info = mapOf("lint" to BotSkillInfo("plugin", "Check grammar"),
            "calc" to BotSkillInfo("bundled", "Calculate totals"))
        compose.setContent {
            LingXiTheme {
                BotSkillPicker(info.keys.toList() + listOf("private:lint", "market:demo"), selection.value, info,
                    explicit = true, onDismiss = {}, onChange = { selection.value = it })
            }
        }
        fun label(id: Int) = compose.activity.getString(id)
        val list = compose.onNodeWithTag("bots.personal.skillOptions")
        val add = label(com.lingxi.code.R.string.bot_catalog_add)
        val clear = label(com.lingxi.code.R.string.bot_catalog_clear)
        val search = compose.onNode(hasSetTextAction())
        search.performTextInput("grammar")
        list.performScrollToNode(hasText(add))
        compose.onNodeWithText(add).performClick()
        compose.runOnIdle { assertEquals(listOf("offline", "lint"), selection.value) }
        compose.onNodeWithText(clear).performClick()
        compose.runOnIdle { assertEquals(listOf("offline"), selection.value) }
        search.performTextClearance()
        list.performScrollToNode(hasText(add))
        compose.onNodeWithText(add).performClick()
        compose.runOnIdle { assertEquals(listOf("offline", "calc", "lint"), selection.value) }
    }

    @Test fun folderSuggestionOnlyOpensOwnerReviewWhenTapped() {
        val suggestion = BotSuggestion.parse("write\nTeam notes\nRevise the summary")!!
        var offers = 0
        compose.setContent { LingXiTheme { BotSuggestionCard(suggestion) { offers++; false } } }
        compose.onNodeWithText("Team notes").assertExists()
        assertEquals(0, offers)
        compose.onNodeWithTag("bots.request.review").performClick()
        compose.onNodeWithText(compose.activity.getString(com.lingxi.code.R.string.bot_request_unavailable)).assertExists()
        assertEquals(1, offers)
    }

    @Test fun onlyClosedLocalAssistantRequestsOfferReview() {
        val open = "```lingxi-request\nread\nNotes\nSummarize"
        val markdown = mutableStateOf(open)
        val allowed = mutableStateOf(true)
        var reviewed: BotSuggestion? = null
        compose.setContent {
            LingXiTheme {
                androidx.compose.runtime.CompositionLocalProvider(
                    LocalBotProposalReview provides { _ -> },
                    LocalBotSuggestionReview provides { reviewed = it; true },
                ) {
                    com.lingxi.code.conversation.AIText(markdown.value, allowBotProposals = allowed.value)
                }
            }
        }
        val card = compose.onNodeWithTag("bots.request.review")
        card.assertDoesNotExist()
        compose.runOnIdle { allowed.value = false; markdown.value = open + "\n```" }
        card.assertDoesNotExist()
        compose.runOnIdle { allowed.value = true }
        card.assertExists().performClick()
        compose.runOnIdle { assertEquals("Notes", reviewed?.label) }
    }

    @Test fun decisionProviderSwitchClearsTheKeyAndChangesTheModel() {
        val team = com.lingxi.code.teams.TeamSummary("team", "Team", 2, "member", 7)
        compose.setContent {
            LingXiTheme {
                androidx.compose.foundation.layout.Column {
                    BotDecisionSettings("owner", team, "bot", null, true) {}
                }
            }
        }
        fun string(id: Int) = compose.activity.getString(id)
        compose.onNodeWithText(string(com.lingxi.code.R.string.bot_service_add)).performClick()
        val save = compose.onNodeWithText(string(com.lingxi.code.R.string.bot_service_save))
        compose.onNodeWithText("gpt-6-luna").assertExists()
        save.assertIsNotEnabled()
        compose.onNodeWithText("API Key").performTextInput("sample")
        save.assertIsEnabled()
        compose.onNodeWithText("Jev · TypeSafe").performClick()
        compose.onNodeWithText("jev-1.16.0").assertExists()
        save.assertIsNotEnabled()
    }

    private fun record() = ProjectRecord("bot", "Research", ProjectStorageKind.Internal, 1, 1,
        visibleModes = setOf(SessionMode.Code), personalBot = PersonalBotProfile())

    @Test fun reloadNeedsConfirmationAndCancelKeepsTheDraft() {
        var confirmed = 0
        val draft = PersonalBotDraft(record(), name = "Unpublished")
        compose.setContent {
            LingXiTheme {
                PersonalBotEditor(draft, emptyList(), false, null, {}, {}, {}, onReload = { confirmed++ })
            }
        }
        compose.onNodeWithTag("bots.personal.save").assertIsNotEnabled()
        val reload = compose.onNodeWithTag("bots.edit.reload")
        reload.performClick()
        compose.onNodeWithText(compose.activity.getString(com.lingxi.code.R.string.cron_keep_editing)).performClick()
        compose.onNodeWithText("Unpublished").assertExists()
        compose.runOnIdle { assertEquals(0, confirmed) }
        reload.performClick()
        val title = compose.activity.getString(com.lingxi.code.R.string.bot_edit_reload)
        compose.onNode(hasText(title) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
        compose.runOnIdle { assertEquals(1, confirmed) }
    }

    @Test fun openingAHistorySearchFindsTheSixthChatAndCanExpandTheGroup() {
        val record = record()
        val chats = (1..6).map { ProjectSessionSummary("id$it", "Note $it", 1, "", 1, SessionMode.Code) }
        val row = PersonalBotRow(record, record.personalBot!!, chats, null, null)
        compose.setContent {
            LingXiTheme {
                PersonalBotDetail(row, {}, {}, {}, {}, {}, {}, directoryQuery = "Note 6")
            }
        }
        val history = compose.onNodeWithTag("bots.personal.history")
        history.performScrollToNode(hasTestTag("bots.personal.session.id6"))
        compose.onNodeWithTag("bots.personal.session.id6").assertIsDisplayed()
        compose.onNodeWithTag("bots.personal.session.id1").assertDoesNotExist()
        history.performScrollToNode(hasTestTag("bots.history.search"))
        compose.onNodeWithTag("bots.history.search").performTextClearance()
        history.performScrollToNode(hasTestTag("bots.history.expand"))
        compose.onNodeWithTag("bots.personal.session.id6").assertDoesNotExist()
        compose.onNodeWithTag("bots.history.expand").performClick()
        history.performScrollToNode(hasTestTag("bots.personal.session.id6"))
        compose.onNodeWithTag("bots.personal.session.id6").assertIsDisplayed()
    }

    @Test fun selectingAProviderVoiceBindsTheModelAndChangingAccountClearsIt() {
        val selected = mutableStateOf<BotVoice?>(null)
        val initial = BotVoice("voice", "provider", profile = "account.one")
        val catalog = BotVoiceCatalog(
            profiles = listOf(RadioOption("account.one", "First"),
                RadioOption("account.two", "Second")),
            models = listOf(RadioOption("m1", "Model 1")),
            voices = listOf(RadioOption("en", "English sample")),
            effectiveModel = "m1", cloud = true)
        compose.setContent { LingXiTheme { BotVoiceEditor(initial, {}, catalog = { _, _ -> catalog }) { selected.value = it } } }
        compose.onNodeWithTag("bots.voice.pick.voice").performScrollTo().performClick()
        compose.onNodeWithText("English sample").performClick()
        compose.onNodeWithText("Model 1").assertExists()
        compose.onNodeWithTag("bots.voice.pick.profile").performScrollTo().performClick()
        compose.onNodeWithText("Second").performClick()
        compose.onNodeWithText("English sample").assertDoesNotExist()
        compose.onNodeWithTag("bots.voice.apply").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(initial.copy(profile = "account.two"), selected.value) }
    }

    @Test fun botVoiceEditorAppliesOnlyTheSelectedLocalOutput() {
        val selected = mutableStateOf<com.lingxi.code.project.BotVoice?>(null)
        compose.setContent { LingXiTheme { BotVoiceEditor(null, {}) { selected.value = it } } }
        compose.onNodeWithTag("bots.voice.voice").performClick()
        compose.onNodeWithTag("bots.voice.system").performClick()
        compose.onNodeWithTag("bots.voice.apply").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(com.lingxi.code.project.BotVoice(reply = "voice", source = "system"), selected.value)
    }

    @Test fun renamingPrivateSkillKeepsBundleAndClearsAutomaticGrant() {
        val old = BotPrivateSkill("notes", "Review", "c".repeat(64))
        val state = mutableStateOf(PersonalBotProfile(privateSkills = listOf(old), skillNames = listOf(old.command, "safe")))
        compose.setContent { LingXiTheme { BotContentDialog(null, state.value, {}) { state.value = it } } }
        fun control(id: String) = compose.onNodeWithTag("bots.library.$id")
        control("notes").performClick()
        control("name").performTextReplacement("revised")
        control("save").performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(listOf(old.copy(name = "revised")), state.value.privateSkills)
            assertEquals(listOf("safe"), state.value.skillNames)
        }
    }

    @Test fun newPrivateSkillIsManualAndRemovalNeedsConfirmation() {
        val profile = mutableStateOf(PersonalBotProfile())
        compose.setContent { LingXiTheme { BotContentDialog(null, profile.value, {}) { profile.value = it } } }
        fun control(id: String) = compose.onNodeWithTag("bots.library.$id")
        control("new").performClick()
        control("name").performTextInput("notes")
        control("save").assertIsNotEnabled()
        control("text").performTextInput("Review")
        control("save").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(listOf(BotPrivateSkill("notes", "Review")), profile.value.privateSkills)
        assertEquals(null, profile.value.skillNames)
        control("notes").performClick()
        control("delete").performScrollTo().performClick()
        assertEquals(1, profile.value.privateSkills.size)
        control("confirm").performClick()
        compose.waitForIdle()
        assertEquals(emptyList<BotPrivateSkill>(), profile.value.privateSkills)
    }
}
