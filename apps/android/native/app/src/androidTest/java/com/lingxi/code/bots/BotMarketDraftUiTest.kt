package com.lingxi.code.bots

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class BotMarketDraftUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    @After fun closeFixture() = finishComposeFixture(compose.activity)

    @Test fun updateNeedsRoleAccessAndLicenseAndNewChoicesResetConfirmation() {
        val old = PersonalBotMarketSource("a", "v1", "a".repeat(64), "1.0.0", "MIT",
            emptyList(), emptyList(), emptyList())
        val source = old.copy(versionId = "v2", releaseDigest = "b".repeat(64), version = "2.0.0")
        val release = CheckedBotRelease(source, "Writer", "Edit", "persona.md", "LICENSE",
            listOf("chat.read_messages"), "{}", emptyMap(), 0, "c".repeat(64))
        val verified = VerifiedBotRelease(release) { error("Opening a file requires a separate tap") }
        val local = PersonalBotProfile(persona = "My role", memory = "Private", market = old)
        val plan = BotMarketUpgrade(local, local.copy(persona = "New role", market = source), release.capabilities)
        var result: PersonalBotProfile? = null
        compose.setContent { LingXiTheme { BotReleaseReview(verified, false, plan) { result = it } } }
        fun field(name: String) = compose.onNodeWithTag("bots.market.package").run {
            performScrollToNode(hasTestTag("bots.market.$name"))
            compose.onNodeWithTag("bots.market.$name")
        }
        field("access").performClick()
        field("approve").performClick()
        field("review").assertIsNotEnabled()
        field("role.false").performClick()
        field("review").assertIsNotEnabled()
        field("approve").performClick()
        field("review").assertIsEnabled()
        field("access").performClick()
        field("review").assertIsNotEnabled()
        field("access").performClick()
        field("review").performClick()
        compose.runOnIdle { assertEquals(local.copy(market = source), result) }
    }

    @Test fun publicFieldsKeepSkillSourceAndReviewOnlyExplicitEntries() {
        val draft = mutableStateOf(BotMarketDraft("Writer", "Edit", "Revise"))
        val reviewing = mutableStateOf(false)
        compose.setContent {
            LingXiTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    if (reviewing.value) PublicPackageReview(draft.value)
                    else PublicPackageFields(draft.value, true) { draft.value = it }
                }
            }
        }
        fun field(name: String) = compose.onNodeWithTag("bots.market.$name")
        field("resourceIDs").assertDoesNotExist()
        field("extras").performClick()
        field("resourceIDs").performScrollTo().performTextReplacement(" guide \n\n terms ")
        field("examples").performScrollTo().performTextReplacement(" Polish \n\n 译文 ")
        field("addSkill").performScrollTo().performClick()
        field("skillName").performScrollTo().performTextReplacement(" revise ")
        val source = "# Revise\n  Keep indentation.\n"
        field("skillText").performScrollTo().performTextReplacement(source)
        field("saveSkill").performClick()
        compose.waitUntil(5_000) { draft.value.skills.isNotEmpty() }
        compose.runOnIdle {
            assertEquals(listOf(BotMarketDraftSkill("revise", source)), draft.value.skills)
            assertEquals(listOf("guide", "terms"), draft.value.resources)
            assertEquals(listOf("Polish", "译文"), draft.value.examples)
            reviewing.value = true
        }
        field("addSkill").assertDoesNotExist()
        compose.onNodeWithText("skills/revise/SKILL.md").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("guide\nterms").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Polish\n译文").performScrollTo().assertIsDisplayed()
        field("skill.0").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText(source)).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText(source).assertIsDisplayed()
        compose.onNodeWithText(compose.activity.getString(R.string.common_close)).performClick()
        compose.runOnIdle { reviewing.value = false }
        field("skill.0").performScrollTo().performClick()
        field("deleteSkill").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(emptyList<BotMarketDraftSkill>(), draft.value.skills) }
        field("skill.0").assertDoesNotExist()
    }
}
