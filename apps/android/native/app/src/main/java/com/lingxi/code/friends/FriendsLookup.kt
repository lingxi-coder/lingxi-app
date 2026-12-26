package com.lingxi.code.friends

import com.lingxi.code.teams.TeamMessageFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONObject

/** How a confirmed lookup ended (D7). */
internal sealed interface FriendOutcome {
    /** A request went out and waits for the other person. */
    data class RequestSent(val name: String) : FriendOutcome

    /** The friendship exists: `redeem`, `accept` and a mutual `request` all end here, and the caller opens the chat. */
    data class NowFriends(val uid: String, val name: String) : FriendOutcome
}

/**
 * What a lookup flow shows: the proof being looked up, the card it found, and what the confirming tap is doing. [error] belongs to the
 * last step that failed; a failed confirmation whose outcome is unknown ([FriendsError.definitive] false) may be tapped again.
 */
internal data class LookupState(
    val proof: FriendProof? = null,
    val result: LookupResult? = null,
    val looking: Boolean = false,
    val confirming: Boolean = false,
    val error: FriendsError? = null,
    val outcome: FriendOutcome? = null,
    val matches: List<LookupResult>? = null,
    val coolingDown: Boolean = false,
)

/**
 * One "look somebody up, then ask" flow (D6, D7, D8, D15). The Add friend screen, a friend link opened from outside and a Team member's
 * Add friend each have their own, so they never trample each other. The lookup only fills the card; nothing is requested, accepted or
 * redeemed until [confirm]. [awaitFriend] returns once the new friend's card has arrived (or the wait gave up), so the chat it opens has
 * its pair team; [announce] tells the workspace how a confirmation ended.
 */
internal class FriendLookup(
    private val scope: CoroutineScope,
    private val post: suspend (Map<String, Any>) -> JSONObject,
    private val awaitFriend: suspend (uid: String) -> Unit,
    private val announce: (FriendOutcome) -> Unit,
) {
    private val mutable = MutableStateFlow(LookupState())
    val state: StateFlow<LookupState> = mutable.asStateFlow()
    private var job: Job? = null
    private var cooldownJob: Job? = null
    private var attempt: Attempt? = null

    /** The request id minted for a confirming tap, with what it was minted for. */
    private data class Attempt(val proof: FriendProof, val note: String, val requestId: String)

    /** Looks [proof] up. A new lookup replaces the card and drops the request id of the old one. */
    fun lookup(proof: FriendProof) {
        job?.cancel()
        attempt = null
        mutable.value = LookupState(proof = proof, looking = true, coolingDown = state.value.coolingDown)
        job = scope.launch {
            try {
                val result = LookupResult.parse(post(FriendsLogic.lookupBody(proof)))
                coroutineContext.ensureActive()
                mutable.update { it.copy(result = result, looking = false) }
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                coroutineContext.ensureActive()
                mutable.update { it.copy(looking = false, error = FriendsError.of(error)) }
            }
        }
    }

    fun searchHandles(handle: String, debounce: Boolean) {
        val current = state.value
        if (current.coolingDown || current.looking || current.confirming) return
        if (current.matches?.isNotEmpty() == true || (debounce && current.matches != null)) return
        clear()
        if (!debounce) mutable.update { it.copy(looking = true) }
        job = scope.launch {
            try {
                if (debounce) delay(350)
                mutable.update { it.copy(looking = true) }
                val rows = post(mapOf("action" to "searchHandles", "query" to handle)).getJSONArray("results")
                val matches = List(rows.length()) { LookupResult.parse(rows.getJSONObject(it)) }
                coroutineContext.ensureActive()
                mutable.value = LookupState(matches = matches)
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                coroutineContext.ensureActive()
                val failure = FriendsError.of(error)
                mutable.update { it.copy(looking = false, error = failure) }
                if (failure == FriendsError.RateLimited) {
                    val wait = ((error as? TeamMessageFailure)?.retryAfterMs ?: 60_000L).coerceIn(1L, 60_000L)
                    mutable.update { it.copy(coolingDown = true) }
                    cooldownJob?.cancel()
                    cooldownJob = scope.launch {
                        delay(wait)
                        mutable.update { it.copy(coolingDown = false) }
                    }
                }
            }
        }
    }

    fun select(found: LookupResult) {
        val handle = found.handle ?: return
        val matches = state.value.matches ?: return
        if (state.value.confirming || found !in matches) return
        clearSelection()
        mutable.update { it.copy(proof = FriendProof.Handle(handle, found.uid), result = found) }
    }

    fun clearSelection() {
        if (state.value.confirming) return
        attempt = null
        mutable.update { it.copy(proof = null, result = null, error = null, outcome = null) }
    }

    /**
     * The confirming tap: `redeem` for a friend link, `accept` when the other person asked first, otherwise `request` (with [note], never
     * for a link). A friend, or a request already sent, has nothing to confirm. The request id is minted now and reused only to retry this
     * same confirmation after an unknown outcome; it is never persisted (D18).
     */
    fun confirm(note: String) {
        val current = mutable.value
        val proof = current.proof ?: return
        val found = current.result ?: return
        if (current.looking || current.confirming || current.outcome != null) return
        val body = when {
            found.relation == FriendRelation.Friends -> return
            proof is FriendProof.Code -> confirmation(proof, "")
            found.relation == FriendRelation.Incoming -> buildMap {
                put("action", "accept")
                put("otherUid", found.uid)
                found.version?.let { put("expectedVersion", it) }
            }
            found.relation == FriendRelation.Outgoing -> return
            else -> confirmation(proof, note)
        }
        mutable.update { it.copy(confirming = true, error = null) }
        job = scope.launch {
            try {
                val answer = post(body)
                coroutineContext.ensureActive()
                val friendUid = answer.optString("uid").ifEmpty { found.uid }
                val outcome = if (answer.getString("state") == "outgoing") FriendOutcome.RequestSent(found.displayName) else FriendOutcome.NowFriends(friendUid, found.displayName)
                if (outcome is FriendOutcome.NowFriends) awaitFriend(friendUid)
                coroutineContext.ensureActive()
                attempt = null
                mutable.update { current ->
                    val matches = if (outcome is FriendOutcome.RequestSent) current.matches?.map { peer ->
                        if (peer.uid == found.uid) peer.copy(relation = FriendRelation.Outgoing) else peer
                    } else current.matches
                    current.copy(confirming = false, outcome = outcome, matches = matches)
                }
                announce(outcome)
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                coroutineContext.ensureActive()
                val failure = FriendsError.of(error)
                if (failure.definitive) attempt = null
                mutable.update { it.copy(confirming = false, error = failure) }
            }
        }
    }

    private fun confirmation(proof: FriendProof, note: String): Map<String, Any> {
        val id = attempt?.takeIf { it.proof == proof && it.note == note }?.requestId ?: FriendsLogic.newRequestId()
        attempt = Attempt(proof, note, id)
        return FriendsLogic.confirmBody(proof, id, note)
    }

    /** Drops the card, the code and any request id: editing the field, closing the sheet, cancelling, or an account change (D19). */
    fun clear() {
        job?.cancel()
        job = null
        attempt = null
        mutable.value = LookupState(coolingDown = state.value.coolingDown)
    }

    fun reset() {
        cooldownJob?.cancel()
        cooldownJob = null
        clear()
        mutable.update { it.copy(coolingDown = false) }
    }
}
