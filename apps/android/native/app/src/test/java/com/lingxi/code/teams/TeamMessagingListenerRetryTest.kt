package com.lingxi.code.teams

import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GetTokenResult
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.EventListener
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.FirebaseFirestoreException.Code
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.QueryDocumentSnapshot
import com.google.firebase.firestore.QuerySnapshot
import com.google.firebase.firestore.SnapshotMetadata
import com.google.firebase.firestore.Source
import java.nio.file.Files
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.mockito.Mockito.*

@OptIn(ExperimentalCoroutinesApi::class)
class TeamMessagingListenerRetryTest {
    @Test fun ordinaryTeamDirectoryDropsPrivateDmsAndKeepsTheSelectedGroup() = runTest {
        Harness(backgroundScope).use { h ->
            h.open()
            val legacy = "retired_private"
            h.directory.last().events.onEvent(querySnapshot(false, FIRST, legacy, SECOND, privateIds = setOf(legacy)), null)
            assertEquals(listOf(FIRST, SECOND), h.model.state.value.cache?.conversations?.map { it.id })
            assertEquals(FIRST, h.model.state.value.selected)
        }
    }

    @Test fun partialDirectoryRetainsAnEvictedSelectionUntilItsExactServerQueryDeniesMembership() = runTest {
        Harness(backgroundScope).use { h ->
            h.open()
            val page = (1..50).map { "a_" + it.toString().padStart(3, '0') }.toTypedArray()
            h.directory.single().events.onEvent(querySnapshot(false, *page), null)
            assertTrue(h.model.state.value.directoryHasMore)
            assertTrue(h.next.isEmpty())
            h.recent.single().events.onEvent(querySnapshot(false, FIRST, SECOND), null)
            h.exact.single().events.onEvent(querySnapshot(true), null)
            assertEquals(FIRST, h.model.state.value.selected)
            assertTrue(h.model.state.value.directoryCached)
            h.exact.single().events.onEvent(querySnapshot(false, FIRST), null)
            assertFalse(h.model.state.value.directoryCached)
            h.recent.single().events.onEvent(querySnapshot(false, SECOND), null)
            assertEquals(FIRST, h.model.state.value.selected)
            assertTrue(h.model.state.value.cache!!.conversations.any { it.id == FIRST })
            h.exact.single().events.onEvent(querySnapshot(false), null)
            assertEquals("", h.model.state.value.selected)
            assertFalse(h.model.state.value.revoked)
            assertFalse(h.model.state.value.cache!!.conversations.any { it.id == FIRST })
            verify(h.exact.single().registration).remove()
            h.exact.single().events.onEvent(querySnapshot(false, FIRST), null)
            assertFalse(h.model.state.value.cache!!.conversations.any { it.id == FIRST })
        }
    }

    @Test fun cursorPageIsOnDemandAndMissingActivityIndexDoesNotDisableTheDirectory() = runTest {
        Harness(backgroundScope).use { h ->
            h.open()
            h.model.select("")
            val page = (1..50).map { "a_" + it.toString().padStart(3, '0') }.toTypedArray()
            h.directory.single().events.onEvent(querySnapshot(false, *page), null)
            h.recent.single().fail(Code.FAILED_PRECONDITION)
            assertFalse(h.model.state.value.directoryCached)
            assertTrue(h.model.state.value.directoryHasMore)
            assertTrue(h.next.isEmpty())
            var complete = false
            h.model.withCompleteDirectory { complete = true }
            assertTrue(h.model.state.value.directoryLoading)
            h.next.single().events.onEvent(querySnapshot(true), null)
            assertFalse(complete)
            h.next.single().events.onEvent(querySnapshot(false, SECOND), null)
            assertTrue(complete)
            assertFalse(h.model.state.value.directoryHasMore)
            assertEquals(page.toList() + SECOND, h.model.state.value.cache!!.conversations.map { it.id })
            h.directory.single().events.onEvent(querySnapshot(false, FIRST), null)
            verify(h.next.single().registration).remove()
            h.next.single().events.onEvent(querySnapshot(false, SECOND), null)
            assertEquals(listOf(FIRST), h.model.state.value.cache!!.conversations.map { it.id })
        }
    }

    @Test fun directoryReattachesAndAcceptsAnEmptyServerSnapshot() = runTest {
        Harness(backgroundScope).use { h ->
            h.open()
            runCurrent()
            val prior = checkNotNull(h.model.state.value.cache?.threads?.get(FIRST))
            val first = h.directory.single()
            first.fail(Code.UNAVAILABLE)
            first.events.onEvent(querySnapshot(false), null)
            verify(first.registration).remove()
            assertEquals(FIRST, h.model.state.value.selected)
            assertTrue(h.model.state.value.directoryCached)
            waitFor(999)
            assertEquals(1, h.directory.size)
            waitFor(1)
            val second = h.directory.last()
            second.events.onEvent(querySnapshot(true), null)
            assertSame(prior, h.model.state.value.cache?.threads?.get(FIRST))
            second.fail(Code.DEADLINE_EXCEEDED)
            waitFor(1_999)
            assertEquals(2, h.directory.size)
            waitFor(1)
            val third = h.directory.last()
            third.events.onEvent(querySnapshot(false, FIRST, SECOND, titleSuffix = " updated"), null)
            assertSame(prior, h.model.state.value.cache?.threads?.get(FIRST))
            assertEquals("$FIRST updated", h.model.state.value.cache?.conversations?.first()?.title)
            third.fail(Code.UNAVAILABLE)
            waitFor(1_000)
            assertEquals(4, h.directory.size)
            h.directory.last().events.onEvent(querySnapshot(false), null)
            assertEquals("", h.model.state.value.selected)
            assertTrue(h.model.state.value.cache?.conversations.orEmpty().isEmpty())
            assertFalse(h.model.state.value.directoryCached)
            verify(h.firstRead.single().registration).remove()
        }
    }

    @Test fun selectedReadRecoversManuallyAndOldSelectionCallbacksCannotApply() = runTest {
        Harness(backgroundScope).use { h ->
            h.open()
            runCurrent()
            val prior = checkNotNull(h.model.state.value.cache?.threads?.get(FIRST))
            val first = h.firstRead.single()
            first.fail(Code.FAILED_PRECONDITION)
            waitFor(30_000)
            assertEquals(1, h.firstRead.size)
            h.model.reconnect()
            assertEquals(2, h.firstRead.size)
            assertEquals(1, h.directory.size)
            assertSame(prior, h.model.state.value.cache?.threads?.get(FIRST))
            first.fail(Code.PERMISSION_DENIED)
            assertFalse(h.model.state.value.revoked)
            val second = h.firstRead.last()
            second.fail(Code.UNAVAILABLE)
            waitFor(1_000)
            assertEquals(3, h.firstRead.size)
            assertEquals(FIRST, h.model.state.value.selected)
            h.firstRead.last().fail(Code.UNAVAILABLE)
            h.model.select(SECOND)
            waitFor(30_000)
            assertEquals(3, h.firstRead.size)
            assertEquals(SECOND, h.model.state.value.selected)
            assertFalse(h.model.state.value.revoked)
            h.secondRead.single().fail(Code.PERMISSION_DENIED)
            assertFalse(h.model.state.value.revoked)
            assertEquals(listOf(FIRST), h.model.state.value.cache?.conversations?.map { it.id })
            assertEquals("", h.model.state.value.selected)
        }
    }

    @Test fun cacheOnlyHistoryIsReplacedWhenAnUnchangedDirectoryReturnsFromTheServer() = runTest {
        Harness(backgroundScope).use { h ->
            val cached = querySnapshot(true)
            val remote = querySnapshot(false)
            val response = TaskCompletionSource<QuerySnapshot>()
            `when`(h.history(FIRST).get()).thenReturn(Tasks.forResult(cached))
            `when`(h.history(FIRST).get(Source.SERVER)).thenReturn(response.task)
            h.open(cached = true)
            runCurrent()
            assertTrue(h.model.state.value.offline)
            verify(h.history(FIRST), never()).get(Source.SERVER)
            h.directory.single().events.onEvent(querySnapshot(false, FIRST, SECOND), null)
            runCurrent()
            verify(h.history(FIRST)).get(Source.SERVER)
            assertTrue(h.model.state.value.offline)
            response.setResult(remote)
            runCurrent()
            assertFalse(h.model.state.value.offline)
        }
    }

    @Test fun memberRetryCapsAtThirtySecondsAndRechecksGenerationBeforeReopeningTeamWatches() = runTest {
        Harness(backgroundScope).use { h ->
            h.open()
            h.signals.single().fail(Code.UNAVAILABLE)
            waitFor(1_000)
            assertEquals(2, h.signals.size)
            val waits = listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L)
            for (wait in waits) {
                val count = h.member.size
                h.member.last().fail(Code.UNAVAILABLE)
                waitFor(wait - 1)
                assertEquals(count, h.member.size)
                waitFor(1)
                assertEquals(count + 1, h.member.size)
            }
            verify(h.directory.single().registration).remove()
            verify(h.signals.last().registration).remove()
            verify(h.firstRead.single().registration).remove()
            val current = h.member.last()
            current.events.onEvent(document(true), null)
            assertEquals(1, h.directory.size)
            assertEquals(1, h.firstRead.size)
            current.events.onEvent(document(false), null)
            assertEquals(2, h.directory.size)
            h.directory.last().events.onEvent(querySnapshot(false, FIRST, SECOND), null)
            assertEquals(2, h.firstRead.size)
            assertEquals(FIRST, h.model.state.value.selected)
            current.fail(Code.UNAVAILABLE)
            h.model.reconnect()
            val newMember = h.member.last()
            newMember.events.onEvent(document(false, generation = 2L), null)
            val count = h.member.size
            waitFor(30_000)
            assertEquals(count, h.member.size)
            assertTrue(h.model.state.value.revoked)
        }
    }

    private fun TestScope.waitFor(time: Long) {
        advanceTimeBy(time)
        runCurrent()
    }

    private class Harness(scope: CoroutineScope) : AutoCloseable {
        private val folder = Files.createTempDirectory("team-message-listeners-").toFile()
        private val auth = mock(FirebaseAuth::class.java)
        private val db = mock(FirebaseFirestore::class.java, RETURNS_DEEP_STUBS)
        private val root = db.collection("teams").document(TEAM)
        val member = watch(root.collection("members").document(UID))
        private val conversations = root.collection("conversations").whereArrayContains("memberUids", UID)
        val directory = watch(conversations.limit(50))
        val recent = watch(conversations.orderBy("lastMessage.at", Query.Direction.DESCENDING).limit(50))
        val exact = watch(conversations.orderBy(FieldPath.documentId()).startAt(FIRST).endAt(FIRST).limit(1))
        val next = watch(conversations.orderBy(FieldPath.documentId()).startAfter("a_050").limit(50))
        val signals = watch(root.collection("signals"))
        val firstRead = watchThread(FIRST)
        val secondRead = watchThread(SECOND)
        val model = TeamMessagingModel(scope, folder, auth = auth, db = db)

        init {
            val user = mock(FirebaseUser::class.java)
            `when`(user.uid).thenReturn(UID)
            // Hold the unrelated HTTP refresh while exercising Firestore on virtual time.
            `when`(user.getIdToken(false)).thenReturn(TaskCompletionSource<GetTokenResult>().task)
            `when`(auth.currentUser).thenReturn(user)
        }

        fun open(cached: Boolean = false) {
            model.start(UID, TeamSummary(TEAM, "Listener test", 2, "member", 1L))
            member.single().events.onEvent(document(false), null)
            directory.single().events.onEvent(querySnapshot(cached, FIRST, SECOND), null)
            assertEquals(listOf(FIRST, SECOND), model.state.value.cache?.conversations?.map { it.id })
            model.select(FIRST)
            firstRead.single().events.onEvent(document(false), null)
        }

        fun history(id: String): Query = root.collection("conversations").document(id).collection("messages")
            .orderBy("seq", Query.Direction.DESCENDING).limit(50)

        private fun watchThread(id: String): List<Watch<DocumentSnapshot>> {
            val page = Tasks.forResult(querySnapshot(false))
            `when`(history(id).get()).thenReturn(page)
            `when`(history(id).get(Source.SERVER)).thenReturn(page)
            return watch(root.collection("conversations").document(id).collection("reads").document(UID))
        }

        private fun watch(document: DocumentReference): List<Watch<DocumentSnapshot>> {
            val watches = mutableListOf<Watch<DocumentSnapshot>>()
            doAnswer { call -> mock(ListenerRegistration::class.java).also { watches.add(Watch(call.getArgument(1), it)) } }
                .`when`(document).addSnapshotListener(eq(MetadataChanges.INCLUDE), any<EventListener<DocumentSnapshot>>())
            return watches
        }

        private fun watch(query: Query): List<Watch<QuerySnapshot>> {
            val watches = mutableListOf<Watch<QuerySnapshot>>()
            doAnswer { call -> mock(ListenerRegistration::class.java).also { watches.add(Watch(call.getArgument(1), it)) } }
                .`when`(query).addSnapshotListener(eq(MetadataChanges.INCLUDE), any<EventListener<QuerySnapshot>>())
            return watches
        }

        override fun close() { model.stop(); folder.deleteRecursively() }
    }

    private data class Watch<T>(val events: EventListener<T>, val registration: ListenerRegistration) {
        fun fail(code: Code) {
            val error = mock(FirebaseFirestoreException::class.java)
            `when`(error.code).thenReturn(code)
            events.onEvent(null, error)
        }
    }

    private companion object {
        const val TEAM = "team_listener"
        const val UID = "listener_user"
        const val FIRST = "chat_first"
        const val SECOND = "chat_second"

        fun document(cached: Boolean, generation: Long = 1L) = mock(DocumentSnapshot::class.java).also { doc ->
            `when`(doc.getLong("generation")).thenReturn(generation)
            val metadata = metadata(cached)
            `when`(doc.metadata).thenReturn(metadata)
        }

        fun querySnapshot(cached: Boolean, vararg ids: String, titleSuffix: String = "", privateIds: Set<String> = emptySet()) = mock(QuerySnapshot::class.java).also { snapshot ->
            val docs = ids.map { id -> mock(QueryDocumentSnapshot::class.java).also { doc ->
                `when`(doc.id).thenReturn(id)
                `when`(doc.data).thenReturn(mapOf("kind" to (if (id in privateIds) "dm" else "group"), "title" to id + titleSuffix, "participants" to listOf("user:$UID", "user:other"),
                    "lastSeq" to 0L, "lastChangeSeq" to 0L, "lastMessage" to null))
            } }
            `when`(snapshot.documents).thenReturn(docs)
            val metadata = metadata(cached)
            `when`(snapshot.metadata).thenReturn(metadata)
        }

        fun metadata(cached: Boolean) = mock(SnapshotMetadata::class.java).also { `when`(it.isFromCache).thenReturn(cached) }
    }
}
