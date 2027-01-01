package com.lingxi.code.bots

import androidx.activity.ComponentActivity
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.friends.FriendBotsScreen
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamMember
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamMessagingState
import com.lingxi.code.teams.TeamSummary
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PersonalFriendPublicationUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    @After fun closeFixture() = finishComposeFixture(compose.activity)

    private val pair = TeamSummary("f_active_1", "Ann", 2, "member", 1)
    private val members = listOf(TeamMember("me", "Myself", "member", 1), TeamMember("peer", "Ann", "member", 1))

    @Test fun localSharingLogUsesTheProvidedReaderAndRefreshesWithoutSwitchingChats() {
        val card = TeamBotCard("shared_1", "Reader", "", TeamMemberRef("me", 1), 1, "published",
            true, true, 0, JSONObject(), JSONObject(), "project1")
        val queries = mutableListOf<Pair<String?, Int>>()
        val read: com.lingxi.code.teams.TeamTriageRead = { cursor, limit ->
            queries.add(cursor to limit)
            com.lingxi.code.teams.TeamTriagePage(emptyList())
        }
        compose.setContent {
            LingXiTheme {
                com.lingxi.code.teams.TeamTriageLogDialog(card, null, read, {}, {})
            }
        }
        compose.onNodeWithTag("teams.triage.refresh").performClick()
        compose.runOnIdle { assertEquals(listOf(null to 20, null to 20), queries) }
    }

    @Test fun addingAndRemovingSharedDocumentsRequiresExplicitTextBeforePublication() {
        val profile = PersonalBotProfile(persona = "Private role", model = "provider/model")
        val record = ProjectRecord("project1", "Research", ProjectStorageKind.Internal, 1, 1,
            visibleModes = setOf(SessionMode.Code), personalBot = profile)
        val bot = PersonalBotRow(record, profile, emptyList(), null, null)
        val directory = TeamPublicationDirectory.from("me", pair, members, record.id, emptyList(), emptyList(), "peer")
        var draft by mutableStateOf(directory.initialDraft().copy(role = "Shared"))
        compose.setContent {
            LingXiTheme {
                LazyColumn(Modifier.testTag("publication")) {
                    teamPublicationForm(bot, directory, draft, true, true, { draft = it }, {})
                }
            }
        }
        fun node(tag: String) = compose.onNodeWithTag("publication").performScrollToNode(hasTestTag(tag))
            .let { compose.onNodeWithTag(tag) }
        node("bots.team.addFile").performClick()
        val id = compose.runOnIdle { draft.documents.single().id }
        node("bots.team.publish").assertIsNotEnabled()
        node("bots.team.docName.$id").performTextReplacement("Agenda")
        node("bots.team.docText.$id").performTextReplacement("Review")
        node("bots.team.publish").assertIsEnabled()
        compose.runOnIdle { assertEquals("Review", draft.documents.single().text) }
        node("bots.team.docRemove.$id").performClick()
        compose.runOnIdle { assertEquals(true, draft.documents.isEmpty()) }
        node("bots.team.addSkill").performClick()
        compose.runOnIdle { assertEquals(true, draft.documents.single().skill) }
    }

    @Test fun shareEntryRequiresAnOnlineFriendshipAndVerifiedDirectory() {
        var clicked = false
        var state by mutableStateOf(TeamMessagingState(botsLoaded = true, offline = true, directoryReady = true))
        compose.setContent {
            LingXiTheme {
                FriendBotsScreen(state, members, "me", 1, showBack = true, onBack = {}, onMessage = {},
                    onStop = {}, onReconnect = {}, onShare = { clicked = true })
            }
        }
        val share = compose.onNodeWithTag("friends.bots.share")
        share.assertIsNotEnabled()
        compose.runOnIdle { state = state.copy(offline = false, botsFailed = true) }
        share.assertIsNotEnabled()
        compose.runOnIdle { state = state.copy(botsFailed = false) }
        share.assertIsEnabled().performClick()
        compose.runOnIdle {
            assertEquals(true, clicked)
            state = state.copy(revoked = true)
        }
        share.assertIsNotEnabled()
    }

    @Test fun friendExamplesPassTheSelectedBotAndTextOnlyToTheDraftAction() {
        val bot = TeamBotCard("bot_0001", "Writer", "", TeamMemberRef("peer", 1), 1, "published",
            true, true, 0, JSONObject(), JSONObject(), null, examples = listOf("Polish this draft"))
        val opened = mutableListOf<Pair<String, String>>()
        var state by mutableStateOf(TeamMessagingState(bots = listOf(bot), botsLoaded = true, offline = false))
        compose.setContent {
            LingXiTheme {
                FriendBotsScreen(state, members, "me", 1, showBack = true, onBack = {},
                    onMessage = { error("Wrong action") }, onStop = {}, onReconnect = {},
                    onExample = { id, text -> opened.add(id to text) })
            }
        }
        val example = compose.onNodeWithTag("teams.bot.example.bot_0001.0")
        example.assertIsEnabled().performClick()
        compose.runOnIdle {
            assertEquals(listOf("bot_0001" to "Polish this draft"), opened)
            state = state.copy(bots = listOf(bot.copy(permitted = false)))
        }
        example.assertIsNotEnabled()
    }

    @Test fun sharingUsesAnExplicitRoleAndExamplesAndNeverOffersTeamManagement() {
        val profile = PersonalBotProfile(persona = "Private role", memory = "Never shared", model = "provider/model")
        val record = ProjectRecord("project1", "Research", ProjectStorageKind.Internal, 1, 1,
            visibleModes = setOf(SessionMode.Code), personalBot = profile)
        val bot = PersonalBotRow(record, profile, emptyList(), null, null)
        val directory = TeamPublicationDirectory.from("me", pair, members, record.id, emptyList(), emptyList(), "peer")
        var draft by mutableStateOf(directory.initialDraft())
        var action: PublicationAction? = null
        compose.setContent {
            LingXiTheme {
                LazyColumn(Modifier.testTag("publication")) {
                    teamPublicationForm(bot, directory, draft, true, true, { draft = it }, { action = it })
                }
            }
        }
        val list = compose.onNodeWithTag("publication")
        compose.onNodeWithText("Private role").assertDoesNotExist()
        compose.onNodeWithText("Never shared").assertDoesNotExist()
        for (label in listOf(R.string.local_bot_team_revoke, R.string.local_bot_team_audience,
            R.string.local_bot_team_accept, R.string.local_bot_team_outgoing)) {
            compose.onNodeWithText(compose.activity.getString(label)).assertDoesNotExist()
        }
        compose.onNodeWithTag("bots.team.role").performTextReplacement("Shared role")
        list.performScrollToNode(hasTestTag("bots.team.example.0"))
        compose.onNodeWithTag("bots.team.example.0").performTextReplacement("Plan a trip")
        list.performScrollToNode(hasTestTag("bots.team.publish"))
        compose.onNodeWithTag("bots.team.publish").assertIsEnabled().performClick()
        compose.runOnIdle {
            assertEquals(PublicationAction.Publish, action)
            assertEquals(listOf("Plan a trip"), draft.publicExamples)
            assertEquals("Shared role", draft.role)
            assertEquals(true, draft.allMembers)
        }
    }
}
