package com.lingxi.code.bots

import androidx.activity.ComponentActivity
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToKey
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.conversation.AIText
import com.lingxi.code.conversation.PlanAwareText
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.BotMarketSkill
import com.lingxi.code.project.BotMarketResource
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectSessionSummary
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamMember
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamSummary
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** No device projects, credentials, or remote connections are needed. */
@RunWith(AndroidJUnit4::class)
class PersonalBotsUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    @After fun closeFixture() = finishComposeFixture(compose.activity)

    @Test fun onlyCompletedAssistantProseOnALocalHostCanOfferAProposal() {
        val fence = "```lingxi-bot\n" + """{"name":"Writer","schemaVersion":1,"description":"Edit","persona":"Revise"}""" + "\n```"
        var source by mutableStateOf(fence)
        var local by mutableStateOf(false)
        var assistant by mutableStateOf(true)
        var result: PersonalBotDraft? = null
        compose.setContent {
            LingXiTheme {
                val review: ((PersonalBotDraft) -> Unit)? = if (local) ({ result = it }) else null
                CompositionLocalProvider(LocalBotProposalReview provides review) {
                    if (assistant) PlanAwareText(source) else AIText(source)
                }
            }
        }
        val button = compose.onNodeWithTag("bots.personal.review")
        button.assertDoesNotExist()
        compose.runOnIdle { local = true; assistant = false }
        button.assertDoesNotExist()
        compose.runOnIdle { assistant = true; source = fence.dropLast(3) }
        button.assertDoesNotExist()
        compose.runOnIdle { source = fence.replace("lingxi-bot", "json") }
        button.assertDoesNotExist()
        compose.runOnIdle { source = fence }
        button.assertIsDisplayed().performClick()
        compose.runOnIdle { assertEquals("Writer", result?.name) }
    }

    @Test fun creatingABotSubmitsThePersonaAndMemorySeparately() {
        var result: PersonalBotDraft? = null
        compose.setContent {
            LingXiTheme {
                var draft by remember { mutableStateOf(PersonalBotDraft(null)) }
                PersonalBotEditor(draft, emptyList(), false, null,
                    onChange = { draft = it }, onBack = {}, onSave = { result = draft })
            }
        }
        compose.onNodeWithTag("bots.personal.name").performTextInput("Research")
        compose.onNodeWithTag("bots.personal.persona").performScrollTo().performTextInput("Be concise")
        compose.onNodeWithTag("bots.personal.memory").performScrollTo().performTextInput("Metric")
        compose.onNodeWithTag("bots.personal.save").performClick()
        compose.runOnIdle {
            assertEquals("Research", result?.name)
            assertEquals("Be concise", result?.profile?.persona)
            assertEquals("Metric", result?.profile?.memory)
            assertEquals("default", result?.profile?.permissionMode)
        }
    }

    @Test fun skillPickerPreservesUnavailableSelectionsAndDistinguishesNoneFromAll() {
        var draft by mutableStateOf(PersonalBotDraft(expected = null,
            profile = PersonalBotProfile(skillNames = listOf("unavailable-skill"))))
        compose.setContent {
            LingXiTheme {
                PersonalBotEditor(draft, emptyList(), false, null, onChange = { draft = it },
                    onBack = {}, onSave = {}, skills = listOf("inspect"))
            }
        }
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_skills)).performScrollTo().performClick()
        val choices = compose.onNodeWithTag("bots.personal.skillOptions")
        choices.performScrollToNode(hasText("unavailable-skill"))
        compose.onNodeWithText("unavailable-skill").performClick()
        compose.runOnIdle { assertEquals(emptyList<String>(), draft.profile.skillNames) }
        choices.performScrollToNode(hasText("inspect"))
        compose.onNodeWithText("inspect").performClick()
        compose.runOnIdle { assertEquals(listOf("inspect"), draft.profile.skillNames) }
        val all = compose.activity.getString(R.string.local_bot_skills_all)
        choices.performScrollToNode(hasText(all))
        compose.onNodeWithText(all).performClick()
        compose.runOnIdle { assertEquals(null, draft.profile.skillNames) }
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_skills_selected)).performClick()
        compose.runOnIdle { assertEquals(listOf("inspect"), draft.profile.skillNames) }
    }

    private fun marketForm() = PersonalBotDraft(null, "Market", PersonalBotProfile(
        skillNames = emptyList(), market = PersonalBotMarketSource("market", "v1", "a".repeat(64), "1.0.0", "Custom",
            listOf(BotMarketSkill("demo", "b".repeat(64))), listOf(BotMarketResource("docs", true)), listOf("Example"))))

    @Test fun installedExamplesAreAvailableToCopyWithoutSendingAnything() {
        compose.setContent { LingXiTheme { BotMarketExamples(marketForm().profile.market!!.examples) } }
        compose.onNodeWithTag("bots.market.examples").performClick()
        compose.onNodeWithText("Example").assertIsDisplayed().assertHasClickAction()
        compose.onNodeWithText(compose.activity.getString(R.string.extension_directory_copy_hint)).assertIsDisplayed()
    }

    @Test fun marketSkillsRequireExplicitApprovalEvenWhenACodeSkillHasTheSameName() {
        var draft by mutableStateOf(marketForm())
        compose.setContent {
            LingXiTheme {
                PersonalBotEditor(draft, emptyList(), false, null, onChange = { draft = it },
                    onBack = {}, onSave = {}, skills = listOf("demo"))
            }
        }
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_skills)).performScrollTo().performClick()
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_skills_all)).assertDoesNotExist()
        compose.onNodeWithTag("bots.personal.skillOptions").performScrollToNode(hasText("market:demo"))
        compose.onNodeWithText("market:demo").performClick()
        compose.runOnIdle { assertEquals(listOf("market:demo"), draft.profile.skillNames) }
        compose.onNodeWithText("market:demo").performClick()
        compose.runOnIdle { assertEquals(emptyList<String>(), draft.profile.skillNames) }
    }

    @Test fun marketReferenceCanBeBoundAndRevokedWithoutChangingRequirements() {
        var draft by mutableStateOf(marketForm())
        compose.setContent {
            LingXiTheme {
                PersonalBotEditor(draft, emptyList(), false, null, onChange = { draft = it }, onBack = {}, onSave = {})
            }
        }
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_market_source)).performScrollTo().performClick()
        val list = compose.onNodeWithTag("bots.market.bindings")
        list.performScrollToNode(hasTestTag("bots.market.resource.docs"))
        compose.onNodeWithTag("bots.market.resource.docs").performTextInput("Reference")
        compose.runOnIdle {
            assertEquals(null, draft.profile.market!!.resources.single().text)
            assertEquals("Reference", draft.profileForSave().market!!.resources.single().text)
        }
        // The bindings sheet moves with IME insets. Finish editing before
        // scrolling to the newly inserted action and tapping it.
        androidx.test.espresso.Espresso.closeSoftKeyboard()
        compose.waitForIdle()
        val revoke = compose.activity.getString(R.string.local_bot_market_revoke)
        list.performScrollToNode(hasText(revoke))
        compose.onNodeWithText(revoke).assertIsDisplayed().performClick()
        compose.onNodeWithText(revoke).assertDoesNotExist()
        compose.runOnIdle { assertEquals(marketForm(), draft) }
    }

    @Test fun teamPublicationLazilyDisplaysMembersAndKeepsPeerDirectionsIndependent() {
        val profile = PersonalBotProfile(model = "provider/model")
        val record = ProjectRecord("bot", "Research", ProjectStorageKind.Internal, 1, 1,
            visibleModes = setOf(SessionMode.Code), personalBot = profile)
        val bot = PersonalBotRow(record, profile, emptyList(), null, null)
        val team = TeamSummary("team_001", "Team", 1_000, "member", 7)
        val members = List(1_000) { TeamMember("member_$it", "Member $it", "member", 1) }
        val peers = List(300) {
            TeamBotCard("bot_$it", "Peer $it", "", TeamMemberRef("member_0", 1), 1, "published",
                true, false, 0, JSONObject(), JSONObject(), null)
        }
        val directory = TeamPublicationDirectory.from("owner", team, members, record.id, peers, emptyList())
        var draft by mutableStateOf(PersonalTeamDraft("Role", members = directory.roster.take(200).toSet(), accept = "listed"))
        compose.setContent {
            LingXiTheme {
                LazyColumn(Modifier.testTag("publication")) {
                    teamPublicationForm(bot, directory, draft, eligible = true, enabled = true, update = { draft = it }, confirm = {})
                }
            }
        }
        val list = compose.onNodeWithTag("publication")
        compose.onNodeWithText("Member 999").assertDoesNotExist()
        compose.onNodeWithText("Peer 150").assertDoesNotExist()
        list.performScrollToKey(team.memberKey(members.last()))
        compose.onNodeWithText("Member 999").assertIsNotEnabled()
        list.performScrollToKey(team.memberKey(members.first()))
        compose.onNodeWithText("Member 0").assertIsOn().performClick()
        list.performScrollToKey(team.memberKey(members.last()))
        compose.onNodeWithText("Member 999").performClick().assertIsOn()
        list.performScrollToKey(team.peerKey("from", peers[150]))
        compose.onNodeWithText("Peer 150").performClick().assertIsOn()
        list.performScrollToKey(team.peerKey("to", peers[150]))
        compose.onNodeWithText("Peer 150").assertIsOff()
        compose.runOnIdle {
            assertEquals(200, draft.members.size)
            assertEquals(setOf("bot_150"), draft.from)
            assertEquals(emptySet<String>(), draft.to)
        }
    }

    @Test fun detailUsesExactChatIdentityAndSeparateProjectAndScheduleActions() {
        val events = mutableListOf<String>()
        val profile = PersonalBotProfile()
        val record = ProjectRecord("bot", "Research", ProjectStorageKind.Internal, 1, 1,
            visibleModes = setOf(SessionMode.Code), personalBot = profile)
        val chat = ProjectSessionSummary("thread", "Notes", 1, "", 1, SessionMode.Code, transcriptPath = "/test")
        val row = PersonalBotRow(record, profile, listOf(chat), running = null, awaiting = "thread")
        compose.setContent {
            LingXiTheme {
                PersonalBotDetail(row, onBack = {}, onEdit = { events += "edit" }, onChat = { events += it ?: "new" },
                    onWorkspace = { events += "workspace" }, onSchedule = { events += "schedule" }, onRemove = { events += "remove" })
            }
        }
        compose.onNodeWithTag("bots.personal.edit").performClick()
        compose.onNodeWithTag("bots.personal.newChat").performScrollTo().performClick()
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_workspace)).performScrollTo().performClick()
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_schedule)).performScrollTo().performClick()
        // Displaying these entry points must not require a signed-in account or start a publication.
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_team_action)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(compose.activity.getString(R.string.local_bot_market_publish)).performScrollTo().assertIsDisplayed()
        val list = compose.onNodeWithTag("bots.personal.history")
        list.performScrollToNode(hasTestTag("bots.personal.session.thread"))
        compose.onNodeWithTag("bots.personal.session.thread").performClick()
        compose.onNodeWithText(compose.activity.getString(R.string.remote_status_requires_action)).assertIsDisplayed()
        val remove = compose.activity.getString(R.string.local_bot_remove)
        list.performScrollToNode(hasText(remove))
        compose.onNodeWithText(remove).performClick()
        compose.runOnIdle { assertEquals(listOf("edit", "new", "workspace", "schedule", "thread", "remove"), events) }
    }
}
