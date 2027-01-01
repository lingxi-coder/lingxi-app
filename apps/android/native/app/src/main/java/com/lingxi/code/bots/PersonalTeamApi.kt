package com.lingxi.code.bots

import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.teams.TEAMS_API_ROOT
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamHttp
import com.lingxi.code.teams.TeamMessageFailure
import com.lingxi.code.teams.TeamSummary
import com.lingxi.code.teams.TeamsViewModel
import com.lingxi.code.teams.objects
import java.util.UUID
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** No tokens or Firebase credentials are included in the durable publication command. */
internal class PersonalTeamApi(val user: FirebaseUser) {
    private val auth = FirebaseAuth.getInstance()
    private fun checkAccount() {
        if (auth.currentUser !== user) throw TeamMessageFailure("INVALID_SESSION")
    }

    private suspend fun request(path: String, body: JSONObject? = null, beforeSend: () -> Unit = {}): JSONObject {
        checkAccount()
        val token = TeamHttp.idToken(auth, user) ?: throw TeamMessageFailure("INVALID_SESSION")
        checkAccount()
        beforeSend()
        val reply = TeamHttp.request("$TEAMS_API_ROOT/v1/teams$path", token, body)
        checkAccount()
        return reply
    }

    suspend fun command(teamId: String, generation: Long, action: String, payload: JSONObject,
                        commandId: String = UUID.randomUUID().toString(), beforeSend: () -> Unit = {}): JSONObject =
        request("/messages", teamCommand(teamId, generation, action, payload, commandId), beforeSend)

    suspend fun history(teamId: String, generation: Long, conversationId: String, before: Long): JSONObject =
        request("/messages", JSONObject().put("action", "history").put("teamId", teamId)
            .put("generation", generation).put("conversationId", conversationId).put("before", before))

    suspend fun teams(): List<TeamSummary> =
        request("").getJSONArray("teams").objects().map { TeamsViewModel.summary(it) }

    suspend fun directory(store: PersonalTeamBindings, team: TeamSummary, projectId: String,
                          friendUid: String? = null): TeamPublicationDirectory {
        require(team.id.matches(Regex("[A-Za-z0-9_-]{8,64}")))
        require(team.friendship == (friendUid != null))
        val response = request("/" + team.id)
        val detail = TeamsViewModel.detail(response)
        if (detail.team.id != team.id || detail.team.generation != team.generation ||
            (response.getJSONObject("team").opt("kind") == "pair") != team.friendship ||
            team.friendship && detail.team.memberCount != 2) throw TeamMessageFailure("STALE_MEMBERSHIP")
        val bots = mutableListOf<TeamBotCard>()
        var after: String? = null
        do {
            val cursor = after
            val page = command(team.id, team.generation, "listSharedBots", JSONObject().put("after", cursor))
            val cards = page.getJSONArray("bots").objects().map(TeamBotCard::parse)
            after = page.opt("nextCursor") as? String
            require(cards.size <= 100 && (after == null || after == cards.lastOrNull()?.sharedBotId && (cursor == null || after > cursor)))
            bots.addAll(cards)
        } while (after != null)
        val local = store.local(user.uid, team, projectId)
        checkAccount()
        return TeamPublicationDirectory.from(user.uid, team, detail.members, projectId, bots, local, friendUid)
    }

    suspend fun publish(store: PersonalTeamBindings, bot: PersonalBotRow, directory: TeamPublicationDirectory,
                        draft: PersonalTeamDraft, current: () -> Boolean) {
        checkAccount()
        if (!current()) throw TeamMessageFailure("BOT_REVISION_CONFLICT")
        val publication = PersonalTeamPublication.prepare(
            bot, directory.team, user.uid, UUID.randomUUID().toString(), draft, directory.roster, directory.peerIds,
            directory.previous?.binding, directory.current, directory.sharedBotId, directory.friendUid,
        )
        store.stage(publication)
        if (!current()) throw TeamMessageFailure("BOT_REVISION_CONFLICT")
        val reply = request("/messages", publication.command) {
            if (!current()) throw TeamMessageFailure("BOT_REVISION_CONFLICT")
        }
        withContext(NonCancellable) { store.confirm(publication, reply) }
    }

    suspend fun stop(store: PersonalTeamBindings, bot: PersonalBotRow, directory: TeamPublicationDirectory, remove: Boolean) {
        val team = directory.team
        require(!remove || !team.friendship)
        val card = requireNotNull(directory.current)
        require(card.ownedBy(user.uid, team.generation, bot.record.id) && (remove || card.state == "published"))
        val response = command(team.id, team.generation, if (remove) "deleteSharedBot" else "pauseSharedBot",
            JSONObject().put("sharedBotId", card.sharedBotId).put("expectedRevision", card.revision))
        check(response.getString("sharedBotId") == card.sharedBotId && response.getLong("revision") == card.revision + 1)
        withContext(NonCancellable) { store.stop(user.uid, team, card, remove) }
    }
}
