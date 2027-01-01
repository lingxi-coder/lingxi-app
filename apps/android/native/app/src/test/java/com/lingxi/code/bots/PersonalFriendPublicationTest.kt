package com.lingxi.code.bots

import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.teams.ComposerDraft
import com.lingxi.code.teams.PairTeam
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamBotEntry
import com.lingxi.code.teams.TeamBotEntryContext
import com.lingxi.code.teams.TeamMember
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamMessageCache
import com.lingxi.code.teams.TeamMessagingState
import com.lingxi.code.teams.TeamSummary
import java.io.File
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PersonalFriendPublicationTest {
    @get:Rule val temp = TemporaryFolder()
    private val pair = TeamSummary("f_friendship_1", "Ann", 2, "member", 1)
    private val owner = TeamMemberRef("owner_01", 1)
    private val peer = TeamMemberRef("friend_1", 1)
    private val members = listOf(owner, peer).map { TeamMember(it.uid, it.uid, "member", it.generation) }
    private val profile = PersonalBotProfile("Editor", "Private instructions", "Private notes", "models/editor")
    private val project = ProjectRecord("project_1", "Writer", ProjectStorageKind.Internal, 1, 1,
        visibleModes = setOf(SessionMode.Code), personalBot = profile)
    private val bot = PersonalBotRow(project, profile, emptyList(), null, null)
    private val draft = PersonalTeamDraft("Shared editor", allMembers = true, examples = listOf(" Revise ", " ", "概括"))
    private fun publish(input: PersonalTeamDraft = draft, team: TeamSummary = pair, friend: String? = peer.uid,
                        prior: PersonalTeamBinding? = null, card: TeamBotCard? = null) =
        PersonalTeamPublication.prepare(bot, team, owner.uid, "host_001", input, setOf(owner, peer), setOf("otherbot"),
            prior, card, "bot_0001", friend)

    private fun receipt(publication: PersonalTeamPublication) = JSONObject().put("sharedBotId", "bot_0001")
        .put("revision", publication.binding.revision).put("grantIds", JSONArray().put(publication.binding.grantId))

    @Test fun friendDmUsesThePinnedWorkspaceWithoutDependingOnOrdinaryTeamSelection() {
        val pinned = PairTeam(owner.uid, pair)
        val cache = TeamMessageCache(owner.uid, pair.id, pair.generation)
        val state = TeamMessagingState(cache = cache, botsLoaded = true, offline = false)
        fun context(value: TeamMessagingState, uid: String = owner.uid) =
            TeamBotEntry.friendContext(pinned, uid, pair, value, 3)
        assertEquals(TeamBotEntryContext(owner.uid, pair.id, pair.generation, 3), context(state))
        assertNull(context(state, "signed_out"))
        assertNull(context(state.copy(cache = null)))
        assertNull(context(state.copy(cache = cache.copy(uid = "somebody"))))
        assertNull(context(state.copy(cache = cache.copy(teamId = "f_fresh_pair"))))
        assertNull(context(state.copy(cache = cache.copy(generation = 2))))
        assertNull(context(state.copy(revoked = true)))
    }

    @Test fun examplesSeedOnlyEmptyDraftsAndRecheckAfterColdReads() = runBlocking {
        val example = "How do I get there?"
        var editable = true
        suspend fun seed(previous: Result<ComposerDraft?>) =
            TeamBotEntry.exampleDraft(example, { previous }) { editable }
        assertEquals(ComposerDraft(example), seed(Result.success(null)))
        assertEquals(ComposerDraft(example), seed(Result.success(ComposerDraft())))
        assertNull(seed(Result.success(ComposerDraft("Existing"))))
        assertNull(seed(Result.success(ComposerDraft(replyToId = "reply"))))
        assertNull(seed(Result.failure(IllegalStateException("unavailable"))))
        assertNull(TeamBotEntry.exampleDraft(example, { editable = false; Result.success(null) }) { editable })
        assertNull(TeamBotEntry.exampleDraft(example, { error("revoked") }) { editable })
    }

    @Test fun pairOnlyUsesItsTwoMembersAndTextRoleWithoutAnyDelegation() {
        val published = publish()
        val command = published.command
        val payload = command.getJSONObject("payload")
        assertEquals(pair.id, command.getString("teamId"))
        assertEquals("all", payload.getJSONObject("usePolicy").getString("mode"))
        listOf("autoReply", "acceptDelegation", "acceptFrom", "delegateTo", "delegation", "scope").forEach {
            assertFalse(payload.has(it))
        }
        val capabilities = payload.getJSONObject("deployment").getJSONObject("capabilities")
        listOf("delegation", "durableWait", "writeOperations").forEach { assertFalse(capabilities.getBoolean(it)) }
        for (secret in listOf(profile.memory, profile.persona, draft.role, peer.uid, profile.model)) {
            assertFalse(command.toString().replace("\\/", "/").contains(secret))
        }
        assertEquals(peer.uid, published.binding.friendUid)
        assertEquals(listOf("Revise", "概括"), published.draft().examples)
        assertEquals(published.binding, PersonalTeamPublication.decode(JSONObject(published.record.toString())).binding)
        capabilities.put("delegation", true)
        assertThrows(IllegalArgumentException::class.java) { PersonalTeamPublication.decode(published.record) }
    }

    @Test fun mismatchedRosterAndInjectedTeamControlsAreRejected() {
        fun directory(rows: List<TeamMember>) =
            TeamPublicationDirectory.from(owner.uid, pair, rows, project.id, emptyList(), emptyList(), peer.uid)
        assertTrue(directory(members).initialDraft().allMembers)
        for (bad in listOf(members.take(1), members + members.first().copy(uid = "third"),
            members.map { it.copy(generation = 2) }, members.map { it.copy(role = "owner") })) {
            assertThrows(IllegalArgumentException::class.java) { directory(bad) }
        }
        for (bad in listOf(draft.copy(allMembers = false, members = setOf(peer)), draft.copy(members = setOf(owner)),
            draft.copy(accept = "team_bots"), draft.copy(from = setOf("otherbot")), draft.copy(to = setOf("otherbot")))) {
            assertThrows(IllegalArgumentException::class.java) { publish(bad) }
        }
        assertThrows(IllegalArgumentException::class.java) { publish(friend = "stranger") }
        assertThrows(IllegalArgumentException::class.java) { publish(friend = null) }
        assertThrows(IllegalArgumentException::class.java) { publish(team = pair.copy(id = "ordinary")) }
    }

    @Test fun bothPublicationModesLimitExamplesByCountAndUtf8Bytes() {
        val valid = "界".repeat(666) + "ab"
        for (friend in listOf(peer.uid, null)) {
            val summary = if (friend == null) pair.copy(id = "ordinary") else pair
            val input = draft.copy(examples = listOf(valid, "Two", "Three"))
            assertEquals(input, publish(input, summary, friend).draft())
            for (bad in listOf(input.examples + "Four", listOf(valid + "c"), listOf("a\u0000b"), listOf("a\uD800"))) {
                assertThrows(IllegalArgumentException::class.java) { publish(draft.copy(examples = bad), summary, friend) }
            }
        }
    }

    @Test fun pauseAndMembershipLossRetireOnlyTheMatchingFriendHostAcrossRestarts() = runBlocking {
        val file = File(temp.root, "sharing.json")
        val store = PersonalTeamBindings(file)
        val first = publish()
        store.stage(first)
        store.confirm(first, receipt(first))
        store.background(first.binding, "enabled")
        val reopened = PersonalTeamBindings(file)
        reopened.load()
        assertEquals(first.binding, reopened.bindings.value.single())
        reopened.friendHostDenied(first.binding, "SERVICE_UNAVAILABLE")
        assertTrue(reopened.backgroundGrants.value.isNotEmpty())
        reopened.friendHostDenied(first.binding, "DEPLOYMENT_REQUIRED")
        assertTrue(reopened.bindings.value.isEmpty())
        assertTrue(reopened.backgroundGrants.value.isEmpty())
        val card = TeamBotCard("bot_0001", project.name, profile.description, owner, 2, "paused",
            false, false, 0, JSONObject(), JSONObject(), project.id, examples = listOf("Example from server"))
        val directory = TeamPublicationDirectory.from(owner.uid, pair, members, project.id, listOf(card),
            reopened.local(owner.uid, pair, project.id), peer.uid)
        assertEquals(card.examples, directory.initialDraft().examples)
        val second = publish(directory.initialDraft(), prior = directory.previous!!.binding, card = card)
        reopened.stage(second)
        reopened.confirm(second, receipt(second))
        reopened.friendHostDenied(first.binding, "DEPLOYMENT_REQUIRED")
        assertEquals(second.binding, reopened.bindings.value.single())
        val newPair = pair.copy(id = "f_friendship_2")
        val next = publish(team = newPair)
        reopened.stage(next)
        reopened.confirm(next, receipt(next))
        reopened.background(next.binding, "new-approval")
        reopened.friendHostDenied(second.binding, "MEMBERSHIP_REQUIRED")
        val restored = PersonalTeamBindings(file)
        restored.load()
        assertEquals(listOf(next.binding), restored.bindings.value)
        assertTrue(restored.local(owner.uid, pair, project.id).isEmpty())
        assertEquals(mapOf(next.binding.deploymentId to "new-approval"), restored.backgroundGrants.value)
    }

    @Test fun restoredHostChecksTheRequesterConversationAndActualCapabilitiesBeforeInference() {
        val published = publish()
        val binding = PersonalTeamPublication.decode(JSONObject(published.record.toString())).binding
        fun task(uid: String = peer.uid, generation: Long = 1) = JSONObject()
            .put("taskId", "tasktest").put("conversationId", "bot_dm_1").put("state", "queued").put("epoch", 0)
            .put("requester", JSONObject().put("uid", uid).put("generation", generation))
            .put("messageId", "msg_test").put("messageSeq", 4).put("sharedBotId", binding.sharedBotId)
        for (bad in listOf(task("unrelated"), task(generation = 2),
            task().put("delegation", JSONObject().put("parentBotId", "otherbot")))) {
            assertThrows(IllegalStateException::class.java) { PersonalTeamRequest(binding, bad) }
        }
        val request = PersonalTeamRequest(binding, task())
        val payload = published.command.getJSONObject("payload")
        val deployment = payload.getJSONObject("deployment")
        val grant = payload.getJSONArray("inputs").getJSONObject(0)
            .put("grantId", binding.grantId).put("publisher", deployment.getJSONObject("owner"))
        val context = JSONObject().put("deployment", deployment).put("task", task()).put("messageId", "msg_test")
            .put("messageSeq", 4).put("inputs", JSONArray().put(grant))
            .put("delegates", JSONArray().put(JSONObject().put("sharedBotId", "otherbot")))
        request.verify(context, running = false)
        assertTrue(request.offers(context).isEmpty())
        val question = JSONObject("""{"id":"msg_test","seq":4,"kind":"text","changeSeq":5,"author":{"kind":"user","uid":"friend_1"},"taskIds":["tasktest"],"text":"Hello"}""")
        val page = JSONObject().put("lastChangeSeq", 5).put("messages", JSONArray().put(question))
        assertEquals("Hello", JSONObject(request.prompt(page, "bot_dm", 5)).getString("request"))
        assertThrows(IllegalStateException::class.java) { request.prompt(page, "group", 5) }
        deployment.getJSONObject("capabilities").put("delegation", true)
        assertThrows(IllegalStateException::class.java) { request.verify(context, running = false) }
    }
}
