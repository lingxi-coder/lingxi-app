package com.lingxi.code.bots

import androidx.activity.ComponentActivity
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.project.BotPrivateSkill
import com.lingxi.code.project.PersonalBotProfile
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

    @Test fun botVoiceEditorAppliesOnlyTheSelectedLocalOutput() {
        val selected = mutableStateOf<com.lingxi.code.project.BotVoice?>(null)
        compose.setContent { LingXiTheme { BotVoiceEditor(null, {}) { selected.value = it } } }
        compose.onNodeWithTag("bots.voice.voice").performClick()
        compose.onNodeWithTag("bots.voice.system").performClick()
        compose.onNodeWithTag("bots.voice.apply").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(com.lingxi.code.project.BotVoice(reply = "voice", source = "system"), selected.value)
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
