package com.lingxi.code.bots

import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.BotMarketResource
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamMember
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamSummary
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class PersonalTeamPublicationTest {
    @get:Rule val tmp = TemporaryFolder()
    private val team = TeamSummary("team_001", "Team", 2, "member", 7)
    private val owner = TeamMemberRef("owner123", team.generation)
    private val member = TeamMemberRef("user_002", 5)
    private val botId = "bot_0001"
    private val profile = PersonalBotProfile("Summary", "Personal role", "Secret memory", "profile/model", revision = 4)
    private val local = ProjectRecord("project_001", "Test", ProjectStorageKind.Internal, 1, 1,
        visibleModes = setOf(SessionMode.Code), personalBot = profile)
    private val bot = PersonalBotRow(local, profile, emptyList(), null, null)
    private val peers = setOf("bot_0002", "bot_0003")
    private val roster = setOf(owner, member)
    private val draft = PersonalTeamDraft("Public role", members = setOf(member), accept = "listed",
        from = setOf("bot_0002"), to = setOf("bot_0003"))
    private fun card(state: String, revision: Long) = TeamBotCard(botId, local.name, profile.description, owner, revision, state,
        true, false, 0, JSONObject(), JSONObject(), local.id)
    private fun publication(change: PersonalTeamDraft = draft, prior: PersonalTeamBinding? = null, card: TeamBotCard? = null) =
        PersonalTeamPublication.prepare(bot, team, owner.uid, "host_001", change, roster, peers, prior, card, botId)
    private fun receipt(publication: PersonalTeamPublication) = JSONObject().put("sharedBotId", botId)
        .put("revision", publication.binding.revision).put("grantIds", JSONArray().put(publication.binding.grantId))

    @Test fun automaticReplyPublishesOnlyCapAndRestoresPrivateHostRules() {
        val rules = BotReplyPolicy(daily = "7", keywords = "confidential", policy = "private direction", approval = "always")
        val p = publication(draft.copy(autoReply = rules))
        val visible = p.command.getJSONObject("payload").getJSONObject("autoReply")
        assertEquals(1, visible.length())
        assertEquals(7, visible.getInt("daily"))
        assertFalse(p.command.toString().contains("confidential"))
        assertFalse(p.command.toString().contains("private direction"))
        assertEquals(rules, PersonalTeamPublication.decode(JSONObject(p.record.toString())).draft().autoReply)
        assertFalse(draft.copy(autoReply = rules.copy(daily = "0")).valid(roster, peers))
    }

    @Test fun publicationIsTextOnlyAndContainsNoPersonalOrProviderData() {
        val prepared = publication()
        val command = prepared.command
        val payload = command.getJSONObject("payload")
        assertEquals("publishSharedBot", command.getString("action"))
        assertEquals("team_001", command.getString("teamId"))
        assertEquals(7L, command.getLong("generation"))
        assertEquals(0L, payload.getLong("expectedRevision"))
        val deployment = payload.getJSONObject("deployment")
        assertEquals(local.id, deployment.getString("instanceId"))
        assertFalse(deployment.has("computer"))
        val capabilities = deployment.getJSONObject("capabilities")
        assertTrue(capabilities.getBoolean("delegation"))
        assertTrue(capabilities.getBoolean("durableWait"))
        assertTrue(prepared.binding.durableWait)
        val prior = JSONObject(prepared.record.toString())
        prior.getJSONObject("command").getJSONObject("payload").getJSONObject("deployment")
            .getJSONObject("capabilities").put("durableWait", false)
        assertFalse(PersonalTeamPublication.decode(prior).binding.durableWait)
        assertFalse(capabilities.getBoolean("writeOperations"))
        assertEquals(1, payload.getJSONArray("inputs").length())
        for (text in listOf(profile.persona, profile.memory, profile.model, draft.role))
            assertFalse(command.toString().replace("\\/", "/").contains(text))
        assertEquals(draft, prepared.draft())
        assertEquals(listOf(member), prepared.binding.audience)
        assertEquals("bot_0002", payload.getJSONArray("acceptFrom").getString(0))
        assertEquals("bot_0003", payload.getJSONArray("delegateTo").getString(0))
        assertEquals(10, payload.getJSONObject("delegation").getInt("daily"))
        val everyone = publication(PersonalTeamDraft(role = "Help", allMembers = true, accept = "team_bots"))
        assertNull(everyone.binding.audience)
        assertFalse(everyone.command.getJSONObject("payload").has("delegation"))
        assertFalse(everyone.command.getJSONObject("payload").has("acceptFrom"))
    }

    @Test fun decisionHistoryMatchesOnlyTheMaintainedTeamPublication() {
        val binding = publication().binding
        assertTrue(binding.canReadTriage(card("published", 1)))
        assertTrue(binding.canReadTriage(card("paused", 2)))
        assertFalse(binding.canReadTriage(card("published", 2)))
        assertFalse(binding.copy(generation = 9).canReadTriage(card("published", 1)))
        assertFalse(binding.copy(projectId = "other").canReadTriage(card("published", 1)))
        assertFalse(binding.copy(sharedBotId = "other").canReadTriage(card("published", 1)))
    }

    @Test fun reviewedTeamFilesStayLocalAndReceiptsCoverEveryInput() {
        val ref = TeamBotDocument(name = "Roadmap", text = "Team notes")
        val skill = TeamBotDocument(name = "Style", text = "Use short sentences", skill = true)
        val pending = publication(draft.copy(documents = listOf(ref, skill)))
        val wire = pending.command.toString()
        for (value in listOf(ref.name, ref.text, skill.name, skill.text)) assertFalse(wire.contains(value))
        val restored = PersonalTeamPublication.decode(JSONObject(pending.record.toString()))
        assertEquals(pending.binding, restored.binding)
        assertEquals(listOf(ref, skill), restored.draft().documents)
        assertEquals(3, restored.binding.grantIds.toSet().size)
        assertThrows(IllegalStateException::class.java) { restored.verifyReceipt(receipt(restored)) }
        restored.verifyReceipt(receipt(restored).put("grantIds", JSONArray(restored.binding.grantIds)))
        val damaged = JSONObject(pending.record.toString())
        damaged.getJSONArray("documents").getJSONObject(0).put("text", "changed")
        assertThrows(IllegalArgumentException::class.java) { PersonalTeamPublication.decode(damaged) }
    }

    @Test fun replacementBumpsOnlyChangedInputsAndRemovalRevokesTheirGrants() {
        val a = TeamBotDocument(name = "a", text = "one")
        val b = TeamBotDocument(name = "b", text = "two")
        val first = publication(draft.copy(documents = listOf(a, b)))
        val second = publication(draft.copy(documents = listOf(a, b.copy(text = "next"))), first.binding, card("published", 1))
        assertEquals(listOf(1L, 2L), second.binding.documents.map { it.revision })
        assertEquals(b.id, second.binding.documents[1].id)
        assertNotEquals(first.binding.definitionDigest, second.binding.definitionDigest)
        assertTrue(first.binding.grantIds.intersect(second.binding.grantIds.toSet()).isEmpty())
        val final = publication(draft, second.binding, card("published", 2))
        assertTrue(final.binding.documents.isEmpty())
        assertEquals(1, final.command.getJSONObject("payload").getJSONArray("inputs").length())
        assertThrows(IllegalArgumentException::class.java) {
            publication(draft.copy(documents = listOf(a.copy(skill = true))), first.binding, card("published", 1))
        }
    }

    @Test fun requiredSlotsStartEmptyAndNeverInheritPersonalData() {
        val installed = profile.copy(market = PersonalBotMarketSource("listing", "release", "a".repeat(64), "1.0.0", "MIT",
            emptyList(), listOf(BotMarketResource("knowledge", true, "Private text")), emptyList()))
        val row = bot.copy(record = local.copy(personalBot = installed), profile = installed)
        val empty = TeamBotDocument.editable(emptyList(), row.profile.missingTeamResources).single()
        assertEquals("", empty.text)
        fun prepare(doc: TeamBotDocument) = PersonalTeamPublication.prepare(row, team, owner.uid, "host_001",
            draft.copy(documents = listOf(doc)), roster, peers, null, null, botId)
        for (doc in listOf(empty, empty.copy(slot = null, text = "Wrong"), empty.copy(skill = true, text = "Wrong")))
            assertThrows(IllegalArgumentException::class.java) { prepare(doc) }
        val value = prepare(empty.copy(text = "Reviewed reference"))
        assertFalse(value.record.toString().contains("Private text"))
        assertEquals("Reviewed reference", value.binding.documents.single().text)
        assertFalse(TeamBotDocument.covers(value.binding.documents, listOf("different")))
    }

    @Test fun sharedTextIsBoundedAndRejectsDuplicateIdentities() {
        val file = TeamBotDocument(name = "中文", text = "a".repeat(16384))
        fun valid(vararg rows: TeamBotDocument) = draft.copy(documents = rows.toList()).valid(roster, peers)
        assertTrue(valid(file))
        assertFalse(valid(file, file))
        assertFalse(valid(file.copy(text = "界".repeat(5462))))
        assertFalse(valid(file.copy(text = "abc\u0000")))
        assertFalse(valid(file.copy(name = "x\ny")))
        assertFalse(valid(*Array(5) { TeamBotDocument(name = "a", text = file.text) }))
        assertFalse(valid(*Array(4) { TeamBotDocument(name = "a", text = file.text, skill = true) }))
        assertFalse(valid(*Array(50) { TeamBotDocument(name = "a", text = "a") }))
    }

    @Test fun teamResourcesRequireIndependentGrantsAndNeverCopyLocalText() {
        fun reviewed(required: Boolean, text: String?): PersonalBotRow {
            val source = PersonalBotMarketSource("listing", "release", "a".repeat(64), "1.0.0", "MIT",
                emptyList(), listOf(BotMarketResource("knowledge", required, text)), emptyList())
            val installed = profile.copy(market = source)
            return bot.copy(record = local.copy(personalBot = installed), profile = installed)
        }
        fun publish(row: PersonalBotRow) = PersonalTeamPublication.prepare(
            row, team, owner.uid, "host_001", draft, roster, peers, null, null, botId)
        for (text in listOf(null, "Private reference")) {
            val row = reviewed(true, text)
            assertEquals(listOf("knowledge"), row.profile.missingTeamResources)
            assertThrows(IllegalArgumentException::class.java) { publish(row) }
        }
        val optional = reviewed(false, "Private reference")
        assertTrue(optional.profile.missingTeamResources.isEmpty())
        assertFalse(publish(optional).record.toString().contains("Private reference"))
    }

    @Test fun invalidAudienceAndDelegationChoicesFailClosed() {
        for (bad in listOf(
            draft.copy(members = emptySet()), draft.copy(members = setOf(member.copy(generation = 6))),
            draft.copy(from = emptySet()), draft.copy(from = setOf("missing_001")), draft.copy(to = setOf(botId)),
            draft.copy(daily = "0"), draft.copy(botQuota = "10001"), draft.copy(role = " \n"), draft.copy(role = "a\u0000b"),
        )) assertThrows(IllegalArgumentException::class.java) { publication(bad) }
        val many = (1..21).map { "bot_peer_$it" }.toSet()
        assertFalse(draft.copy(to = many).valid(roster, peers + many))
        assertFalse(draft.copy(from = many).valid(roster, peers + many))
    }

    @Test fun largeDirectoriesKeepRoleAndGenerationSpecificKeysAndEnforceSelectionLimits() {
        val members = List(1_000) { TeamMember("user_$it", "Same", "member", 5) }
        val peer = card("published", 1).copy(maintainer = member, instanceId = "elsewhere")
        val cards = List(300) { peer.copy(sharedBotId = "peer_$it") }
        val directory = TeamPublicationDirectory.from(owner.uid, team, members, local.id, cards, emptyList())
        val keys = members.map { team.memberKey(it) } +
            cards.map { team.peerKey("from", it) } + cards.map { team.peerKey("to", it) }
        assertEquals(1_600, keys.toSet().size)
        val first = members.first()
        assertNotEquals(team.memberKey(first), team.memberKey(first.copy(generation = first.generation + 1)))
        assertNotEquals(team.memberKey(first), team.copy(generation = 8).memberKey(first))
        assertNotEquals(team.peerKey("from", peer), team.peerKey("from", peer.copy(revision = 2)))
        val allowed = directory.roster.take(200).toSet()
        val selected = directory.peerIds.take(20).toSet()
        val atLimit = draft.copy(members = allowed, from = selected, to = selected)
        assertTrue(atLimit.valid(directory.roster, directory.peerIds))
        assertFalse(atLimit.copy(members = directory.roster.take(201).toSet()).valid(directory.roster, directory.peerIds))
        assertFalse(atLimit.copy(to = directory.peerIds.take(21).toSet()).valid(directory.roster, directory.peerIds))
    }

    @Test fun ambiguousMembersAndPeerIdsAreRejectedBeforeShowingTheDirectory() {
        val row = TeamMember(member.uid, "Member", "member", member.generation)
        val peer = card("published", 1).copy(maintainer = member, instanceId = "elsewhere")
        assertThrows(IllegalArgumentException::class.java) {
            TeamPublicationDirectory.from(owner.uid, team, listOf(row, row.copy(generation = 6)), local.id, emptyList(), emptyList())
        }
        assertThrows(IllegalArgumentException::class.java) {
            TeamPublicationDirectory.from(owner.uid, team, listOf(row), local.id, listOf(peer, peer.copy(revision = 2)), emptyList())
        }
    }

    @Test fun publishingAgainUsesCurrentMembershipAndIncrementsOnlyChangedInputs() {
        val prior = publication().binding
        val paused = card("paused", 2)
        val next = publication(draft, prior, paused).binding
        assertEquals(3L, next.revision)
        assertEquals(2L, next.accountEpoch)
        assertEquals(prior.resourceId, next.resourceId)
        assertEquals(1L, next.resourceRevision)
        assertNotEquals(prior.deploymentId, next.deploymentId)
        assertNotEquals(prior.grantId, next.grantId)
        assertEquals(2L, publication(draft.copy(role = "Updated"), prior, paused).binding.resourceRevision)
        assertThrows(IllegalArgumentException::class.java) { publication(draft, prior, paused.copy(revision = 3)) }
        assertThrows(IllegalArgumentException::class.java) { publication(draft, prior, paused.copy(instanceId = "foreign")) }
        assertThrows(IllegalArgumentException::class.java) { publication(draft, prior, paused.copy(maintainer = member)) }
        assertThrows(IllegalArgumentException::class.java) { publication(draft, prior.copy(generation = 8), paused) }
    }

    @Test fun stagedAndPausedBindingsCannotRunAndDeletingForgetsRole() = runBlocking {
        val file = File(tmp.root, "published.json")
        val store = PersonalTeamBindings(file)
        val first = publication()
        store.stage(first)
        assertTrue(store.bindings.value.isEmpty())
        assertEquals(botId, TeamPublicationDirectory.from(owner.uid, team, emptyList(), local.id, emptyList(),
            store.local(owner.uid, team, local.id)).sharedBotId)
        val bad = receipt(first).put("grantIds", JSONArray().put("other"))
        assertTrue(runCatching { store.confirm(first, bad) }.isFailure)
        assertTrue(store.bindings.value.isEmpty())
        store.confirm(first, receipt(first))
        val restored = PersonalTeamBindings(file)
        restored.load()
        assertEquals(listOf(first.binding), restored.bindings.value)
        assertTrue(restored.local("another", team, local.id).isEmpty())
        assertTrue(restored.local(owner.uid, team.copy(generation = 8), local.id).isEmpty())
        restored.stop(owner.uid, team, card("published", 1), remove = false)
        assertTrue(restored.bindings.value.isEmpty())
        val paused = card("paused", 2)
        val directory = TeamPublicationDirectory.from(owner.uid, team,
            listOf(TeamMember(member.uid, "Member", "member", member.generation + 1)), local.id,
            listOf(paused), restored.local(owner.uid, team, local.id))
        assertTrue(directory.editable)
        assertTrue(directory.initialDraft().members.isEmpty())
        assertTrue(directory.initialDraft().to.isEmpty())
        restored.stop(owner.uid, team, paused, remove = true)
        assertTrue(restored.local(owner.uid, team, local.id).isEmpty())
        assertFalse(file.readText().contains(draft.role))
    }

    @Test fun backgroundHostingRequiresTheExactPublishedDeploymentAndOptInIsNotInherited() = runBlocking {
        val file = File(tmp.root, "host.json")
        val store = PersonalTeamBindings(file)
        val first = publication()
        store.stage(first)
        assertTrue(runCatching { store.background(first.binding, "grant") }.isFailure)
        store.confirm(first, receipt(first))
        assertTrue(store.backgroundGrants.value.isEmpty())
        store.background(first.binding, "grant")
        val reopened = PersonalTeamBindings(file)
        reopened.load()
        assertEquals(mapOf(first.binding.deploymentId to "grant"), reopened.backgroundGrants.value)
        reopened.disableBackground("someone-else", local.id)
        assertTrue(reopened.backgroundGrants.value.isNotEmpty())
        reopened.disableBackground(owner.uid, local.id)
        assertTrue(reopened.backgroundGrants.value.isEmpty())
        reopened.background(first.binding, "another-grant")
        val second = publication(prior = first.binding, card = card("published", 1))
        reopened.stage(second)
        reopened.confirm(second, receipt(second))
        assertTrue(reopened.backgroundGrants.value.isEmpty())
        assertTrue(runCatching { reopened.background(first.binding, "stale-grant") }.isFailure)
        reopened.background(second.binding, "new-grant")
        reopened.stop(owner.uid, team, card("published", 2), remove = false)
        assertTrue(reopened.backgroundGrants.value.isEmpty())
        assertFalse(file.readText().contains("new-grant"))
    }
}
