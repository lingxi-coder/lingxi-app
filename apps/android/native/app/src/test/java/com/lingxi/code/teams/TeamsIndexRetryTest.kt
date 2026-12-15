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
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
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

    @Test fun refreshStartsIndexAndSelectedDetailBeforeEitherTokenArrives() = runTest {
        val auth = mock(FirebaseAuth::class.java)
        val user = mock(FirebaseUser::class.java)
        val pending = TaskCompletionSource<GetTokenResult>()
        `when`(auth.currentUser).thenReturn(user)
        `when`(user.uid).thenReturn("member")
        `when`(user.getIdToken(false)).thenReturn(pending.task)
        val model = TeamsViewModel(this, auth = auth, db = mock(FirebaseFirestore::class.java, RETURNS_DEEP_STUBS))
        try {
            model.start()
            model.select("team_roster")
            advanceTimeBy(80)
            runCurrent()
            verify(user, times(2)).getIdToken(false)
        } finally {
            model.stop()
            pending.setException(IllegalStateException("ended account"))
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
        val generation = AtomicLong(1)
        val listed = AtomicBoolean(true)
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
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serving = thread(isDaemon = true, name = "teams-roster-fixture") {
            try {
                while (!server.isClosed) server.accept().use { request ->
                    val lines = request.getInputStream().bufferedReader(Charsets.US_ASCII)
                    val path = lines.readLine()?.split(' ')?.getOrNull(1).orEmpty()
                    while (!lines.readLine().isNullOrEmpty()) { /* Finish reading the request headers. */ }
                    val team = """{"id":"$teamId","name":"Roster","memberCount":1,"role":"member","generation":${generation.get()}}"""
                    val json = if (path.endsWith("/$teamId"))
                        """{"team":$team,"members":[],"invites":[],"rosterRevision":""}"""
                    else if (listed.get()) """{"teams":[$team]}""" else """{"teams":[]}"""
                    val bytes = json.toByteArray()
                    request.getOutputStream().apply {
                        write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                        write(bytes)
                        flush()
                    }
                }
            } catch (error: SocketException) {
                if (!server.isClosed) throw error
            }
        }
        val model = TeamsViewModel(this, apiRoot = "http://127.0.0.1:${server.localPort}", auth = auth, db = db)

        fun waitFor(milliseconds: Long) {
            advanceTimeBy(milliseconds)
            runCurrent()
        }
        fun loaded(condition: () -> Boolean) {
            repeat(2000) {
                if (condition()) return
                // Keep virtual retry time frozen while the loopback HTTP transport finishes.
                Thread.sleep(5)
                runCurrent()
            }
            check(condition()) { model.state.value.toString() }
        }

        try {
            model.start()
            waitFor(80)
            loaded { model.state.value.teams.singleOrNull()?.generation == 1L }
            model.select(teamId)
            assertEquals(1, watches.size)
            waitFor(80)
            loaded { model.state.value.detail?.team?.generation == 1L }

            val first = watches.single()
            first.events.onEvent(null, unavailable)
            verify(first.registration).remove()
            waitFor(999)
            loaded { !model.state.value.loading }
            assertEquals(1, watches.size)
            waitFor(1)
            assertEquals(2, watches.size)

            val second = watches[1]
            second.events.onEvent(confirmed, null)
            generation.set(2)
            second.events.onEvent(null, unavailable)
            waitFor(80)
            loaded { model.state.value.detail?.team?.generation == 2L }
            assertEquals(3, watches.size)
            second.events.onEvent(null, unavailable)
            waitFor(30_000)
            assertEquals(3, watches.size)

            watches.last().events.onEvent(null, denied)
            waitFor(80)
            loaded { !model.state.value.loading }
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
            listed.set(false)
            model.refresh()
            waitFor(80)
            loaded { !model.state.value.loading }
            // Even a successful detail response cannot restore a team removed from the index.
            assertEquals("", model.state.value.selectedId)
            assertEquals(null, model.state.value.detail)
            assertEquals(emptyList<TeamSummary>(), model.state.value.teams)
        } finally {
            model.stop()
            server.close()
            serving.join(1000)
        }
    }
}
