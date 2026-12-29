package com.lingxi.code.teams

import com.google.firebase.Timestamp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.lingxi.code.push.AccountFirestoreCache
import com.google.firebase.firestore.FirebaseFirestoreException.Code
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import org.json.JSONObject
import java.util.UUID

data class TeamSummary(val id: String, val name: String, val memberCount: Int, val role: String, val generation: Long, val duties: List<String> = emptyList())
data class TeamMember(val uid: String, val displayName: String, val role: String, val generation: Long, val duties: List<String> = emptyList(), val dutyRevision: Long = 0)
data class TeamInvite(val id: String, val role: String, val expiresAt: String, val uses: Int, val maxUses: Int, val revoked: Boolean, val name: String = "", val code: String = "")
data class TeamDetail(val team: TeamSummary, val members: List<TeamMember>, val invites: List<TeamInvite>,
    val profile: TeamProfile? = null, val nextInviteId: String? = null, val rosterRevision: String? = null, val inviteRevision: String? = null)

private fun TeamSummary.hasSameAuthority(other: TeamSummary?) =
    other != null && id == other.id && generation == other.generation && role == other.role && duties.toSet() == other.duties.toSet()

internal fun TeamSummary.hasDuty(duty: String) = role == "owner" || role == "admin" && duty in duties
internal fun TeamSummary.sameInviteScope(other: TeamSummary) = id == other.id && generation == other.generation &&
    role == other.role && hasDuty("manageInvites") && other.hasDuty("manageInvites")

data class TeamProfile(val version: Int, val description: String, val avatar: String?)
data class TeamsState(val uid: String? = null, val teams: List<TeamSummary> = emptyList(), val detail: TeamDetail? = null,
    val selectedId: String = "", val busy: Boolean = false, val loading: Boolean = false, val error: String? = null, val loaded: Boolean = false, val loadError: String? = null,
    val loadingInvites: Boolean = false)


/**
 * The teams list, the selected team's members and invites, and the team commands (create, join, invite, roles, leave, delete).
 * SDK listeners invalidate; only authenticated HTTP responses populate the UI. Owned by [TeamsWorkspace] for the life of the
 * process (it is stopped on sign-out, not when a page closes); [scope] runs on the main thread.
 */
class TeamsViewModel internal constructor(
    private val scope: CoroutineScope,
    private val apiRoot: String = TEAMS_API_ROOT,
    private val auth: FirebaseAuth = FirebaseAuth.getInstance(),
    private val db: FirebaseFirestore = FirebaseFirestore.getInstance(),
    private val sendRequest: suspend (String, String, JSONObject?) -> JSONObject =
        { url, token, body -> TeamHttp.request(url, token, body) },
) {
    private val mutableState = MutableStateFlow(TeamsState())
    val state = mutableState.asStateFlow()
    private class Watch { var registration: ListenerRegistration? = null }
    private var indexWatch: Watch? = null
    private var indexRetry: Job? = null
    private var indexRetryDelay = retryMinimum
    private data class RosterScope(val teamId: String, val generation: Long)
    private var rosterScope: RosterScope? = null
    private var rosterWatch: Watch? = null
    private var rosterRetry: Job? = null
    private var rosterRetryDelay = retryMinimum
    private var refreshJob: Job? = null
    private var indexRefreshPending = false
    private var commandJob: Job? = null
    private var invitePageJob: Job? = null
    private data class InviteAttempt(val generation: Long, val input: Map<String, Any>, val id: String)
    private var inviteAttempt: InviteAttempt? = null
    private var epoch = 0L
    private var revision = 0L
    private var authority = 0L
    private var started = false
    private val authListener = FirebaseAuth.AuthStateListener { accountChanged() }

    fun start() {
        if (started) return
        AccountFirestoreCache.observe(db, this, { it.detachCache() }) { it.rebindCache() }
        started = true; auth.addAuthStateListener(authListener); accountChanged()
    }
    fun stop() {
        if (!started) return
        started = false; auth.removeAuthStateListener(authListener); reset(); mutableState.value = TeamsState()
    }
    private fun reset() {
        epoch++; revision++; refreshJob?.cancel(); commandJob?.cancel()
        indexRefreshPending = false
        cancelInvitePage()
        inviteAttempt = null
        stopRoster()
        indexWatch?.registration?.remove(); indexWatch = null
        indexRetry?.cancel(); indexRetry = null; indexRetryDelay = retryMinimum
        mutableState.value = TeamsState()
    }
    private fun detachCache() {
        if (!started) return
        indexWatch?.registration?.remove(); indexWatch = null
        indexRetry?.cancel(); indexRetry = null
        stopRoster()
    }
    private fun rebindCache() {
        if (!started) return
        detachCache()
        accountChanged()
        syncRoster()
    }
    private fun accountChanged() {
        if (!started) return
        val uid = auth.currentUser?.uid
        if (uid != mutableState.value.uid) { reset(); mutableState.value = TeamsState(uid = uid) }
        if (uid == null || indexWatch != null || indexRetry != null) return
        watchIndex(uid)
        refresh()
    }

    private fun watchIndex(uid: String) {
        val expected = epoch
        fun currentAccount() = started && epoch == expected && auth.currentUser?.uid == uid
        if (!currentAccount() || indexWatch != null || indexRetry != null) return
        val watch = Watch()
        indexWatch = watch
        val registration = AccountFirestoreCache.resolve(db).collection("users").document(uid).collection("teams").addSnapshotListener(MetadataChanges.INCLUDE) { snapshot, error ->
            if (indexWatch !== watch || !currentAccount()) return@addSnapshotListener
            if (error != null) {
                indexWatch = null
                watch.registration?.remove()
                if (!canRetry(error.code)) {
                    indexRetryDelay = retryMinimum
                    changed(expected, invalidated = true)
                    return@addSnapshotListener
                }
                val wait = indexRetryDelay
                indexRetryDelay = minOf(wait * 2, retryMaximum)
                indexRetry = scope.launch {
                    delay(wait)
                    if (epoch != expected) return@launch
                    indexRetry = null
                    watchIndex(uid)
                }
                if (wait == retryMinimum) changed(expected, invalidated = true)
                return@addSnapshotListener
            }
            val fromCache = snapshot?.metadata?.isFromCache != false
            if (!fromCache && snapshot?.documentChanges?.any {
                    it.type == com.google.firebase.firestore.DocumentChange.Type.REMOVED
                } == true) AccountFirestoreCache.revoke(db, uid)
            // Cache-only snapshots do not confirm recovery.
            if (fromCache && indexRetryDelay != retryMinimum) return@addSnapshotListener
            if (!fromCache) indexRetryDelay = retryMinimum
            changed(expected, invalidated = fromCache)
        }
        if (indexWatch === watch) watch.registration = registration else registration.remove()
    }

    private fun changed(expected: Long, invalidated: Boolean, refreshIndex: Boolean = true) {
        if (expected != epoch || !started) return
        // A cache or error snapshot only says "ask again": the last list stays on screen (the server remains the authority for every command).
        if (invalidated) {
            revision++; authority++
            mutableState.update { it.copy(detail = it.detail?.copy(invites = emptyList(), nextInviteId = null), loading = true) }
        }
        scheduleRefresh(refreshIndex)
    }
    fun deselect() {
        cancelInvitePage()
        stopRoster()
        mutableState.update { it.copy(selectedId = "", detail = null) }
    }
    fun clearError() { mutableState.update { it.copy(error = null) } }
    fun select(teamId: String) {
        setSelectedTeam(teamId)
        scheduleRefresh(refreshIndex = false)
    }
    private fun setSelectedTeam(teamId: String) {
        cancelInvitePage()
        mutableState.update { it.copy(selectedId = teamId, detail = null) }
        syncRoster()
    }

    private fun stopRoster() {
        rosterScope = null
        val previous = rosterWatch
        rosterWatch = null
        previous?.registration?.remove()
        rosterRetry?.cancel(); rosterRetry = null; rosterRetryDelay = retryMinimum
    }

    private fun syncRoster() {
        val state = mutableState.value
        val selected = state.teams.firstOrNull { it.id == state.selectedId }?.let { RosterScope(it.id, it.generation) }
        if (rosterScope == selected) return
        stopRoster()
        if (selected != null) {
            rosterScope = selected
            watchRoster(selected)
        }
    }

    private fun watchRoster(selected: RosterScope) {
        val uid = mutableState.value.uid ?: return
        val expected = epoch
        fun current() = started && epoch == expected && auth.currentUser?.uid == uid && rosterScope == selected
        if (!current()) return
        val watch = Watch()
        rosterWatch = watch
        val registration = AccountFirestoreCache.resolve(db).collection("teams").document(selected.teamId).collection("signals").document("membership")
            .addSnapshotListener(MetadataChanges.INCLUDE) { snapshot, error ->
                if (rosterWatch !== watch || !current()) return@addSnapshotListener
                if (error != null) {
                    rosterWatch = null
                    watch.registration?.remove()
                    if (!canRetry(error.code)) {
                        changed(expected, invalidated = true)
                        return@addSnapshotListener
                    }
                    val wait = rosterRetryDelay
                    rosterRetryDelay = minOf(wait * 2, retryMaximum)
                    rosterRetry = scope.launch {
                        delay(wait)
                        if (!current()) return@launch
                        rosterRetry = null
                        watchRoster(selected)
                    }
                    if (wait == retryMinimum) changed(expected, invalidated = true)
                } else if (snapshot == null || snapshot.metadata.isFromCache) {
                    if (rosterRetryDelay == retryMinimum) changed(expected, invalidated = true, refreshIndex = false)
                } else {
                    rosterRetryDelay = retryMinimum
                    val stamp = (snapshot.get("updatedAt") as? Timestamp)?.let { "${it.seconds}:${it.nanoseconds}" }
                    val inviteStamp = (snapshot.get("inviteRevision") as? Timestamp)?.let { "${it.seconds}:${it.nanoseconds}" }
                    val detail = mutableState.value.detail
                    if (inviteStamp != detail?.inviteRevision) {
                        mutableState.update { it.copy(detail = it.detail?.copy(invites = emptyList(), nextInviteId = null)) }
                    }
                    if (stamp != detail?.rosterRevision || inviteStamp != detail?.inviteRevision) {
                        scheduleRefresh(refreshIndex = false)
                    }
                }
            }
        if (rosterWatch === watch) watch.registration = registration else registration.remove()
    }

    fun refresh() {
        mutableState.value.uid?.let(::watchIndex)
        if (rosterWatch == null && rosterRetry == null) rosterScope?.let(::watchRoster)
        scheduleRefresh(refreshIndex = true)
    }
    private fun scheduleRefresh(refreshIndex: Boolean): Job {
        cancelInvitePage()
        // A selection needs detail only. Preserve an outstanding index invalidation when the requests overlap.
        indexRefreshPending = indexRefreshPending || refreshIndex
        refreshJob?.cancel()
        return scope.launch { delay(80); refreshNow() }.also { refreshJob = it }
    }
    private suspend fun refreshNow(): Unit = supervisorScope {
        if (mutableState.value.uid == null) return@supervisorScope
        cancelInvitePage()
        revision++; val request = revision; val expected = epoch; val selected = mutableState.value.selectedId
        val loadIndex = indexRefreshPending
        val detailRequest = if (selected.isEmpty()) null else async { detail(call("/$selected")) }
        mutableState.update { it.copy(loading = true) }
        try {
            if (loadIndex) {
                val list = call().getJSONArray("teams").objects().map(::summary)
                if (request != revision || expected != epoch) return@supervisorScope
                indexRefreshPending = false
                mutableState.update { state ->
                    val listed = list.firstOrNull { it.id == state.selectedId }
                    val retained = state.detail?.takeIf { it.team.hasSameAuthority(listed) }
                    state.copy(teams = list, selectedId = listed?.id.orEmpty(), detail = retained, loadError = null, loaded = true)
                }
                syncRoster()
            }
            if (detailRequest != null && mutableState.value.selectedId == selected) {
                try {
                    val value = detailRequest.await()
                    // Start history again at an authoritative first page after a refresh.
                    if (request == revision && expected == epoch && mutableState.value.selectedId == selected) {
                        val listed = mutableState.value.teams.firstOrNull { it.id == selected }
                        if (value.team.id != selected || listed?.generation != value.team.generation ||
                            loadIndex && !value.team.hasSameAuthority(listed)) {
                            mutableState.update { it.copy(detail = null, loadError = "STALE_MEMBERSHIP") }
                            if (!loadIndex) scheduleRefresh(refreshIndex = true)
                        } else mutableState.update { state ->
                            state.copy(teams = state.teams.map { if (it.id == selected) value.team else it }, detail = value, loadError = null)
                        }
                    }
                } catch (error: CancellationException) { throw error }
                catch (error: Exception) {
                    if (request == revision && expected == epoch && mutableState.value.selectedId == selected) {
                        // Only a lost membership drops the selection; a network blip keeps the team and its last members.
                        val code = errorCode(error)
                        if (code in membershipLost) {
                            stopRoster()
                            mutableState.update { it.copy(teams = it.teams.filterNot { row -> row.id == selected },
                                selectedId = "", detail = null, loadError = code) }
                            if (!loadIndex) scheduleRefresh(refreshIndex = true)
                        } else mutableState.update { it.copy(loadError = code) }
                    }
                }
            }
        } catch (error: CancellationException) { throw error }
        catch (error: Exception) {
            if (request == revision && expected == epoch) {
                if (loadIndex) indexRefreshPending = false
                mutableState.update { it.copy(loadError = errorCode(error)) }
            }
        } finally {
            detailRequest?.cancel()
            if (request == revision && expected == epoch) mutableState.update { it.copy(loading = false) }
        }
    }

    fun loadMoreInvites(team: TeamSummary) {
        val state = mutableState.value
        val detail = state.detail ?: return
        val cursor = detail.nextInviteId ?: return
        val member = state.teams.firstOrNull { it.id == state.selectedId } ?: return
        if (state.uid == null || state.busy || state.loading || invitePageJob != null ||
            !member.sameInviteScope(team) || !member.sameInviteScope(detail.team)) return

        mutableState.update { it.copy(loadingInvites = true, error = null) }
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val request = coroutineContext[Job]
            try {
                val page = call(body = JSONObject().put("action", "listInvites").put("teamId", team.id).put("afterInviteId", cursor))
                if (invitePageJob !== request || mutableState.value.detail !== detail) return@launch
                val merged = (detail.invites + invites(page)).distinctBy(TeamInvite::id)
                val next = inviteCursor(page)?.takeUnless { it == cursor }
                mutableState.update { it.copy(detail = detail.copy(invites = merged, nextInviteId = next)) }
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                if (invitePageJob !== request || mutableState.value.detail !== detail) return@launch
                val code = errorCode(error)
                val resetHistory = code == "ROLE_REQUIRED" || code == "INVITE_UNAVAILABLE" || code in membershipLost
                mutableState.update {
                    if (resetHistory) it.copy(detail = detail.copy(invites = emptyList(), nextInviteId = null), error = code)
                    else it.copy(error = code)
                }
                if (resetHistory) refresh()
            } finally {
                if (invitePageJob === request) {
                    invitePageJob = null
                    mutableState.update { it.copy(loadingInvites = false) }
                }
            }
        }
        invitePageJob = job
        if (!job.start()) cancelInvitePage()
    }

    private fun cancelInvitePage() {
        val job = invitePageJob ?: return
        invitePageJob = null
        job.cancel()
        mutableState.update { it.copy(loadingInvites = false) }
    }

    internal fun createInvite(team: TeamSummary, name: String, role: String, maxUses: Int, ttlSeconds: Int, onSuccess: () -> Unit) {
        if (mutableState.value.busy || mutableState.value.uid == null) return
        val input = mapOf("action" to "invite", "teamId" to team.id, "name" to name.trim(), "role" to role,
            "maxUses" to maxUses, "ttlSeconds" to ttlSeconds)
        val attempt = inviteAttempt?.takeIf { it.generation == team.generation && it.input == input }
            ?: InviteAttempt(team.generation, input, UUID.randomUUID().toString()).also { inviteAttempt = it }
        execute(input + ("requestId" to attempt.id)) {
            if (inviteAttempt == attempt) inviteAttempt = null
            onSuccess()
        }
    }

    fun execute(input: Map<String, Any>, onSuccess: () -> Unit = {}) {
        if (mutableState.value.busy || mutableState.value.uid == null) return
        cancelInvitePage()
        val expected = epoch
        val authorized = authority
        val departingTeam = mutableState.value.teams.firstOrNull { it.id == input["teamId"] }
            ?.takeIf { input["action"] in setOf("leave", "delete") }
        mutableState.update { it.copy(busy = true, error = null) }
        commandJob = scope.launch {
            try {
                val path = if (input["action"] == "updateProfile") "/${input["teamId"]}/profile" else ""
                val result = call(path, JSONObject(input))
                if (expected != epoch) return@launch
                if (input["action"] == "revokeInvite") mutableState.update { state ->
                    val detail = state.detail?.takeIf { it.team.id == input["teamId"] } ?: return@update state
                    val revoked = detail.invites.firstOrNull { it.id == input["inviteId"] } ?: return@update state
                    val invites = detail.invites.map { if (it.id == revoked.id) it.copy(revoked = true, code = "") else it }
                    state.copy(detail = detail.copy(invites = invites))
                }
                if (authorized != authority) { refresh(); return@launch }
                if (departingTeam != null) {
                    mutableState.value.uid?.let { AccountFirestoreCache.revoke(db, it) }
                    val now = mutableState.value
                    val stillSelected = now.selectedId == departingTeam.id &&
                        now.teams.any { it.id == departingTeam.id && it.generation == departingTeam.generation }
                    if (!stillSelected) { refresh(); return@launch }
                    deselect()
                }
                if (input["action"] in setOf("create", "join")) result.optString("teamId").takeIf { it.isNotBlank() }?.let(::setSelectedTeam)
                onSuccess()
                scheduleRefresh(refreshIndex = true).join()
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                if (expected == epoch && (departingTeam == null || mutableState.value.selectedId == departingTeam.id)) {
                    val code = errorCode(error)
                    val display = if (input["action"] == "leave" && code == "TEAM_MEMBER_HAS_BOTS") "TEAM_LEAVE_HAS_BOTS" else code
                    mutableState.update { it.copy(error = display) }
                    if (code == "DUTIES_CHANGED") scheduleRefresh(refreshIndex = false)
                }
            }
            finally { if (expected == epoch) mutableState.update { it.copy(busy = false) } }
        }
    }
    internal suspend fun channel(team: TeamSummary, op: String, fields: JSONObject = JSONObject()): JSONObject =
        call("/messages", JSONObject().put("action", "channelSettings").put("teamId", team.id)
            .put("generation", team.generation).put("request", fields.put("op", op)))

    internal suspend fun joinTeamForChannel(teamId: String, code: String, requestId: String) {
        call(body = JSONObject().put("action", "join").put("code", code).put("requestId", requestId).put("expectedTeamId", teamId))
        scheduleRefresh(refreshIndex = true).join()
    }

    private suspend fun call(path: String = "", body: JSONObject? = null): JSONObject {
        val uid = requireNotNull(mutableState.value.uid)
        val user = requireNotNull(auth.currentUser)
        check(user.uid == uid)
        val token = requireNotNull(TeamHttp.idToken(auth, user))
        check(auth.currentUser?.uid == uid)
        val result = sendRequest("$apiRoot/v1/teams$path", token, body)
        check(auth.currentUser?.uid == uid)
        return result
    }
    private val membershipLost = setOf("MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "NOT_FOUND", "INVALID_SESSION", "SIGN_IN_REQUIRED")
    private fun errorCode(error: Exception) = (error as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE"
    companion object {
        private const val retryMinimum = 1_000L
        private const val retryMaximum = 30_000L
        private fun canRetry(code: Code) = code == Code.UNAVAILABLE || code == Code.DEADLINE_EXCEEDED

        internal fun summary(value: JSONObject) = TeamSummary(value.getString("id"), value.getString("name"), value.getInt("memberCount"), value.getString("role"), value.getLong("generation"), value.optJSONArray("duties")?.strings().orEmpty())
        private fun invites(value: JSONObject) = value.getJSONArray("invites").objects().map { invite ->
            TeamInvite(invite.getString("id"), invite.getString("role"), invite.getString("expiresAt"), invite.getInt("uses"), invite.getInt("maxUses"),
                invite.getBoolean("revoked"), invite.optString("name"), invite.optString("code"))
        }
        private fun inviteCursor(value: JSONObject) = value.stringOrNull("nextInviteId")?.takeIf(String::isNotBlank)

        internal fun detail(value: JSONObject): TeamDetail {
            val members = value.getJSONArray("members")
            return TeamDetail(summary(value.getJSONObject("team")), (0 until members.length()).map { i -> val v = members.getJSONObject(i); TeamMember(v.getString("uid"), v.getString("displayName"), v.getString("role"), v.getLong("generation"), v.optJSONArray("duties")?.strings().orEmpty(), v.optLong("dutyRevision")) },
                invites(value), value.optJSONObject("profile")?.let { TeamProfile(it.optInt("version"), it.optString("description"), it.stringOrNull("avatar")) },
                inviteCursor(value), value.stringOrNull("rosterRevision"), value.stringOrNull("inviteRevision"))
        }
    }
}
