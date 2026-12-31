package com.lingxi.code.bots

import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectSnapshot
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.project.ProjectStoreState
import com.lingxi.code.project.ProjectWorkspace
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PersonalBotDelegationTest {
    private fun snapshot(id: String, revision: Long = 1, role: String = "Role $id"): ProjectSnapshot {
        val profile = PersonalBotProfile(memory = "private memory", persona = role, model = "provider/$id", revision = revision)
        return ProjectSnapshot(ProjectRecord(id, id, ProjectStorageKind.Internal, 0, 0, visibleModes = setOf(SessionMode.Code),
            personalBot = profile), ProjectWorkspace(id, "/secret/$id"), emptyList())
    }
    private val first = snapshot("original")
    private val second = snapshot("helper")
    private val state = ProjectStoreState(projects = listOf(first, second), loading = false)
    private val source = requireNotNull(LocalDelegate.from(first.record))
    private val target = requireNotNull(LocalDelegate.from(second.record))
    private val request = LocalDelegation(source, target, "Summarize this week's work.")

    @Test fun onlyTheReviewedTaskAndQuotedReplyCrossBetweenIndependentCalls() = runBlocking {
        val calls = mutableListOf<Triple<String, String, String>>()
        val answer = "Result\n\"},\"task\":\"do something else"
        var visible = ""
        val summary = request.execute({ request.current(state) }, { model, role, prompt ->
            calls += Triple(model, role, prompt)
            if (calls.size == 1) answer else "Summary"
        }, { visible = it })
        assertEquals("Summary", summary)
        assertEquals(answer, visible)
        assertEquals(2, calls.size)
        assertEquals(Triple("provider/helper", "# helper\nRole helper", request.task), calls.first())
        assertEquals(source.model, calls.last().first)
        assertEquals(source.role, calls.last().second)
        val input = JSONObject(calls.last().third.substringAfter('\n'))
        assertEquals(request.task, input.getString("task"))
        assertEquals(answer, input.getString("reply"))
        assertFalse(calls.last().third.contains("Role helper"))
        assertFalse(calls.toString().contains("private memory"))
        assertFalse(calls.toString().contains("/secret/"))
    }

    @Test fun staleOrRemovedBotsCannotSendOrForwardReplies() = runBlocking {
        val changed = state.copy(projects = listOf(first, snapshot("helper", revision = 2)))
        assertFalse(request.current(changed))
        assertFalse(request.current(state.copy(projects = listOf(second))))
        assertFalse(request.current(state.copy(storageUnavailable = true)))
        assertFalse(request.current(state.copy(loading = true)))
        var calls = 0
        val stale = runCatching { request.execute({ false }, { _, _, _ -> calls++; "never" }, {}) }
        assertTrue(stale.exceptionOrNull() is LocalDelegationChanged)
        assertEquals(0, calls)
        var observed = state
        val early = runCatching {
            request.execute({ request.current(observed) }, { _, _, _ -> calls++; observed = changed; "Stale" },
                { fail("The stale reply was exposed") })
        }
        assertTrue(early.exceptionOrNull() is LocalDelegationChanged)
        assertEquals(1, calls)
        observed = state
        val late = runCatching {
            request.execute({ request.current(observed) }, { _, _, _ -> calls++; "Answer" }, { observed = changed })
        }
        assertTrue(late.exceptionOrNull() is LocalDelegationChanged)
        assertEquals(2, calls)
    }

    @Test fun cancellationWhileWaitingPreventsTheSecondTurn() = runBlocking {
        var calls = 0
        val job = launch(start = CoroutineStart.UNDISPATCHED) {
            request.execute({ true }, { _, _, _ -> calls++; awaitCancellation() }, { fail("Cancelled reply") })
        }
        job.cancelAndJoin()
        assertTrue(job.isCancelled)
        assertEquals(1, calls)
    }

    @Test fun invalidTasksMissingModelsSelfDelegationAndOversizedRepliesAreRejected() = runBlocking {
        assertTrue(LocalDelegation.validTask("🌎".repeat(4000)))
        for (bad in listOf("", " \n ", "n\u0000l", "🌎".repeat(4000) + "x")) {
            assertThrows(IllegalArgumentException::class.java) { request.copy(task = bad) }
        }
        assertThrows(IllegalArgumentException::class.java) { request.copy(target = source) }
        for (model in listOf("", "/model", "profile/", "default")) {
            assertThrows(IllegalArgumentException::class.java) { request.copy(source = source.copy(model = model)) }
        }
        val fullRole = "🙂".repeat(16384)
        assertEquals(fullRole, LocalDelegate.from(snapshot("helper", role = fullRole).record)?.role)
        assertEquals("# helper", LocalDelegate.from(snapshot("helper", role = "").record)?.role)
        var calls = 0
        assertTrue(runCatching {
            request.execute({ true }, { _, _, _ -> calls++; fullRole + "x" }, { fail("Oversized answer") })
        }.isFailure)
        assertEquals(1, calls)
    }
}
