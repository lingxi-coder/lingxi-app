package com.lingxi.code.teams

import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GetTokenResult
import com.google.firebase.firestore.CollectionReference
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.EventListener
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.FirebaseFirestoreException.Code
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.QuerySnapshot
import com.google.firebase.firestore.SnapshotMetadata
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.mockito.Mockito.any
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.eq
import org.mockito.Mockito.mock
import org.mockito.Mockito.RETURNS_DEEP_STUBS
import org.mockito.Mockito.times
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`

@OptIn(ExperimentalCoroutinesApi::class)
class TeamsIndexRetryTest {
    private data class Watch<T>(val events: EventListener<T>, val registration: ListenerRegistration)

    private fun failure(code: Code) = FirebaseFirestoreException("fixture", code)

    @Test fun refreshSharesOneTokenAndStartsBothRequestsBeforeEitherResponseArrives() = runTest {
        val auth = mock(FirebaseAuth::class.java)
        val user = mock(FirebaseUser::class.java)
        val pending = TaskCompletionSource<GetTokenResult>()
        `when`(auth.currentUser).thenReturn(user)
        `when`(user.uid).thenReturn("member")
        `when`(user.getIdToken(false)).thenReturn(pending.task)
        val paths = mutableSetOf<String>()
        val model = TeamsViewModel(this, apiRoot = "https://test.invalid", auth = auth,
            db = mock(FirebaseFirestore::class.java, RETURNS_DEEP_STUBS)) { url, _, _ ->
            paths += java.net.URI(url).path
            kotlinx.coroutines.awaitCancellation()
        }
        try {
            model.start()
            model.select("team_roster")
            advanceTimeBy(80)
            runCurrent()
            verify(user, times(1)).getIdToken(false)
            val token = mock(GetTokenResult::class.java)
            `when`(token.token).thenReturn("fixture")
            pending.setResult(token)
            runCurrent()
            assertEquals(setOf("/v1/teams", "/v1/teams/team_roster"), paths)
            verify(user, times(1)).getIdToken(false)
        } finally {
            model.stop()
            runCurrent()
        }
        assertEquals(TeamsState(), model.state.value)
    }

    @Test fun terminalIndexErrorRetriesUntilConfirmedAndOldAccountsCannotReattach() = runTest {
        val db = mock(FirebaseFirestore::class.java)
        val auth = mock(FirebaseAuth::class.java)
        val users = mock(CollectionReference::class.java)
        `when`(db.collection("users")).thenReturn(users)
        fun index(uid: String): List<Watch<QuerySnapshot>> {
            val user = mock(DocumentReference::class.java)
            val teams = mock(CollectionReference::class.java)
            `when`(users.document(uid)).thenReturn(user)
            `when`(user.collection("teams")).thenReturn(teams)
            val attached = mutableListOf<Watch<QuerySnapshot>>()
            `when`(teams.addSnapshotListener(eq(MetadataChanges.INCLUDE), any<EventListener<QuerySnapshot>>())).thenAnswer {
                mock(ListenerRegistration::class.java).also { registration ->
                    attached.add(Watch(it.getArgument(1), registration))
                }
            }
            return attached
        }

        fun user(uid: String) = mock(FirebaseUser::class.java).also {
            `when`(it.uid).thenReturn(uid)
            // Count refresh attempts without making an HTTP request.
            `when`(it.getIdToken(false)).thenReturn(Tasks.forException<GetTokenResult>(IllegalStateException("fixture")))
        }

        fun snapshot(cached: Boolean) = mock(QuerySnapshot::class.java).also {
            val metadata = mock(SnapshotMetadata::class.java)
            `when`(metadata.isFromCache).thenReturn(cached)
            `when`(it.metadata).thenReturn(metadata)
        }

        val alice = user("alice")
        val bob = user("bob")
        val aliceWatches = index("alice")
        val bobWatches = index("bob")
        val failed = failure(Code.UNAVAILABLE)
        val confirmed = snapshot(cached = false)
        val cached = snapshot(cached = true)
        fun Watch<QuerySnapshot>.fail() = events.onEvent(null, failed)
        fun waitFor(milliseconds: Long) {
            advanceTimeBy(milliseconds)
            runCurrent()
        }

        lateinit var authChanged: FirebaseAuth.AuthStateListener
        doAnswer { authChanged = it.getArgument(0); null }.`when`(auth).addAuthStateListener(any())
        `when`(auth.currentUser).thenReturn(alice)
        val model = TeamsViewModel(this, auth = auth, db = db)
        model.start()
        try {
            val first = aliceWatches.single()
            waitFor(80)
            verify(alice).getIdToken(false)
            first.fail()
            first.events.onEvent(confirmed, null)
            verify(first.registration).remove()
            waitFor(999)
            assertEquals(1, aliceWatches.size)
            verify(alice, times(2)).getIdToken(false)
            waitFor(1)

            val second = aliceWatches[1]
            second.events.onEvent(cached, null)
            waitFor(80)
            verify(alice, times(2)).getIdToken(false)
            second.fail()
            waitFor(1_999)
            assertEquals(2, aliceWatches.size)
            verify(alice, times(2)).getIdToken(false)
            waitFor(1)

            val third = aliceWatches[2]
            third.events.onEvent(confirmed, null)
            waitFor(80)
            verify(alice, times(3)).getIdToken(false)
            third.fail()
            waitFor(1_000)
            assertEquals(4, aliceWatches.size)

            aliceWatches.last().fail()
            `when`(auth.currentUser).thenReturn(bob)
            authChanged.onAuthStateChanged(auth)
            assertEquals(1, bobWatches.size)
            waitFor(30_000)
            assertEquals(4, aliceWatches.size)

            bobWatches.single().fail()
            model.stop()
            waitFor(30_000)
            assertEquals(1, bobWatches.size)
        } finally {
            model.stop()
        }
    }

    @Test fun selectedRosterRecoversButDropsRetriesFromAnOldGenerationOrDeselection() = runTest {
        val teamId = "team_roster"
        val uid = "member"
        var generation = 1L
        var listed = true
        var detailRequested = false
        val auth = mock(FirebaseAuth::class.java)
        val user = mock(FirebaseUser::class.java)
        val token = mock(GetTokenResult::class.java)
        `when`(auth.currentUser).thenReturn(user)
        `when`(user.uid).thenReturn(uid)
        `when`(user.getIdToken(false)).thenReturn(Tasks.forResult(token))
        `when`(token.token).thenReturn("testing")
        val db = mock(FirebaseFirestore::class.java, RETURNS_DEEP_STUBS)
        val membership = db.collection("teams").document(teamId).collection("signals").document("membership")
        val watches = mutableListOf<Watch<DocumentSnapshot>>()
        `when`(membership.addSnapshotListener(eq(MetadataChanges.INCLUDE), any<EventListener<DocumentSnapshot>>())).thenAnswer {
            mock(ListenerRegistration::class.java).also { registration ->
                watches.add(Watch(it.getArgument(1), registration))
            }
        }
        val metadata = mock(SnapshotMetadata::class.java)
        val confirmed = mock(DocumentSnapshot::class.java)
        `when`(confirmed.metadata).thenReturn(metadata)
        val unavailable = failure(Code.DEADLINE_EXCEEDED)
        val denied = failure(Code.PERMISSION_DENIED)
        // Keep request completion and retries on the same test scheduler.
        // Yield so the index and the selected detail can still overlap.
        val model = TeamsViewModel(this, apiRoot = "https://fixture.invalid", auth = auth, db = db) { url, bearer, body ->
            assertEquals("testing", bearer)
            assertEquals(null, body)
            val team = """{"id":"$teamId","name":"Roster","memberCount":1,"role":"member","generation":$generation}"""
            when (url) {
                "https://fixture.invalid/v1/teams/$teamId" -> {
                    detailRequested = true
                    JSONObject("""{"team":$team,"members":[],"invites":[],"rosterRevision":""}""")
                }
                "https://fixture.invalid/v1/teams" -> {
                    // Give the selected detail a chance to finish before removing the team.
                    yield()
                    JSONObject(if (listed) """{"teams":[$team]}""" else """{"teams":[]}""")
                }
                else -> throw AssertionError("Unexpected roster request: $url")
            }
        }

        fun waitFor(milliseconds: Long) {
            advanceTimeBy(milliseconds)
            runCurrent()
        }
        try {
            model.start()
            waitFor(80)
            assertEquals(1L, model.state.value.teams.single().generation)
            model.select(teamId)
            assertEquals(1, watches.size)
            waitFor(80)
            assertEquals(1L, model.state.value.detail?.team?.generation)

            val first = watches.single()
            first.events.onEvent(null, unavailable)
            verify(first.registration).remove()
            waitFor(999)
            assertEquals(false, model.state.value.loading)
            assertEquals(1, watches.size)
            waitFor(1)
            assertEquals(2, watches.size)

            val second = watches[1]
            second.events.onEvent(confirmed, null)
            generation = 2L
            second.events.onEvent(null, unavailable)
            waitFor(80)
            assertEquals(2L, model.state.value.detail?.team?.generation)
            assertEquals(3, watches.size)
            second.events.onEvent(null, unavailable)
            waitFor(30_000)
            assertEquals(3, watches.size)

            watches.last().events.onEvent(null, denied)
            waitFor(80)
            assertEquals(false, model.state.value.loading)
            waitFor(30_000)
            assertEquals(3, watches.size)

            model.deselect()
            model.select(teamId)
            assertEquals(4, watches.size)
            watches.last().events.onEvent(null, unavailable)
            model.deselect()
            waitFor(30_000)
            assertEquals(4, watches.size)

            model.select(teamId)
            detailRequested = false
            listed = false
            model.refresh()
            waitFor(80)
            assertEquals(false, model.state.value.loading)
            assertEquals(true, detailRequested)
            // Even a successful detail response cannot restore a team removed from the index.
            assertEquals("", model.state.value.selectedId)
            assertEquals(null, model.state.value.detail)
            assertEquals(emptyList<TeamSummary>(), model.state.value.teams)
        } finally {
            model.stop()
        }
    }
}
