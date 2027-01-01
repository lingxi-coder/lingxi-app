package com.lingxi.code.bots

import com.lingxi.code.project.BotMarketResource
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectSnapshot
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.project.ProjectStoreState
import com.lingxi.code.project.ProjectWorkspace
import com.lingxi.code.settings.ProviderAccountModelAvailability
import com.lingxi.code.settings.ProviderAccountsState
import com.lingxi.code.teams.TeamMessageFailure
import java.io.IOException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class PersonalTeamHostTest {
    @get:Rule val temporary = TemporaryFolder()
    private val grant = teamConsentDigest("deployid", "account", "route", "consent-A")
    private val binding = PersonalTeamBinding(
        uid = "owner", teamId = "teamtest", generation = 4, sharedBotId = "sharedid",
        projectId = "bot-project", hostId = "hosttest", deploymentId = "deployid", accountEpoch = 2,
        revision = 3, profileRevision = 7, model = "provider/model", persona = "Published role",
        grantId = "granttest", definitionDigest = teamDefinitionDigest("provider/model", teamDigest("Published role"), 7),
        acceptDelegation = "listed", acceptFrom = listOf("parentid"), delegateTo = listOf("targetid"),
        resourceId = "resource", resourceRevision = 2,
    )

    @Test fun requiresAuthorizedLocalProjectAndFixedPublishedRevision() {
        val local = PersonalBotProfile(model = binding.model, persona = "secret role", memory = "private", revision = 7)
        val record = ProjectRecord(binding.projectId, "Project", ProjectStorageKind.Internal, 1, 2,
            visibleModes = emptySet(), personalBot = local)
        val project = ProjectSnapshot(record, ProjectWorkspace(record.id, "/private/location"), emptyList())
        val state = ProjectStoreState(projects = listOf(project), loading = false)
        val route = ProviderAccountModelAvailability("provider", "provider", "model", listOf("account"),
            listOf("account"), emptyList(), emptyList())
        val catalog = ProviderAccountsState(modelAvailability = listOf(route), loaded = true)
        assertTrue(binding.canHost("owner", state, catalog))
        var visits = 0
        val projects = PersonalTeamHostIndex<ProjectSnapshot> { visits++; it.record.id }
        repeat(100) { assertTrue(binding.canHost("owner", state, catalog, projects)) }
        assertEquals(1, visits)
        val duplicate = state.copy(projects = listOf(project, project, project))
        assertFalse(binding.canHost("owner", duplicate, catalog, projects))
        assertTrue(binding.canHost("owner", state, catalog, projects))
        assertFalse(binding.canHost("owner", state.copy(storageUnavailable = true), catalog, projects))
        assertFalse(binding.canHost("owner", state, catalog.copy(error = "stale"), projects))
        // A grant published by a previous version cannot implicitly bind local text to a team.
        fun installed(required: Boolean): ProjectStoreState {
            val source = PersonalBotMarketSource("listing", "v1", "a".repeat(64), "1.0.0", "MIT",
                emptyList(), listOf(BotMarketResource("notes", required, "private")), emptyList())
            val saved = project.copy(record = record.copy(personalBot = local.copy(market = source)))
            return state.copy(projects = listOf(saved))
        }
        assertFalse(binding.canHost("owner", installed(true), catalog))
        val approved = binding.copy(documents = listOf(TeamBotDocument(slot = "notes", text = "Reviewed")))
        assertTrue(approved.canHost("owner", installed(true), catalog))
        assertFalse(approved.canHost("other", installed(true), catalog))
        assertFalse(approved.canHost("owner", installed(false), catalog))
        assertFalse(approved.copy(profileRevision = 6).canHost("owner", installed(true), catalog))
        assertTrue(binding.canHost("owner", installed(false), catalog))
        assertFalse(binding.canHost("owner", state, ProviderAccountsState()))
        assertFalse(binding.canHost("owner", state, catalog.copy(error = "stale")))
        assertFalse(binding.canHost("owner", state, catalog.copy(modelAvailability = emptyList())))
        val blocked = route.copy(eligibleAccountIds = emptyList())
        assertFalse(binding.canHost("owner", state, catalog.copy(modelAvailability = listOf(blocked))))
        assertFalse(binding.canHost(null, state, catalog))
        assertFalse(binding.canHost("other", state, catalog))
        assertFalse(binding.canHost("owner", state.copy(storageUnavailable = true), catalog))
        assertFalse(binding.canHost("owner", state.copy(projects = emptyList()), catalog))
        val ordinary = project.copy(record = record.copy(personalBot = null))
        assertFalse(binding.canHost("owner", state.copy(projects = listOf(ordinary)), catalog))
        assertFalse(binding.copy(projectId = "another").canHost("owner", state, catalog))
        assertFalse(binding.copy(profileRevision = 6).canHost("owner", state, catalog))
        assertFalse(binding.copy(model = "wrong/model").canHost("owner", state, catalog))
    }

    @Test fun indexedDeploymentsRejectDuplicateIdsAndObserveReplacementBindings() {
        val index = PersonalTeamHostIndex(PersonalTeamBinding::deploymentId)
        val replaced = binding.copy(grantId = "changed")
        val other = binding.copy(deploymentId = "other")
        assertEquals(binding, index.of(listOf(binding))[binding.deploymentId])
        assertEquals(mapOf("other" to other), index.of(listOf(binding, replaced, binding, other)))
        assertEquals(replaced, index.of(listOf(replaced))[binding.deploymentId])
        assertTrue(index.of(emptyList()).isEmpty())
    }

    @Test fun nonceGrantMatchesFirebaseContract() {
        assertEquals("8b43ea9aec81dc06d7583bd877dea038d0734240814755aa86f50d746af6b44a",
            binding.hostPermit("tasktest", "ab".repeat(32)))
    }

    @Test fun oversizedRepliesEndAtUnicodeBoundaries() {
        val exact = "你".repeat(2730) + "ok"
        assertEquals(exact, hostedReplyText(exact))
        val large = hostedReplyText("🌿".repeat(3000))
        assertTrue(large.endsWith("🌿…"))
        assertFalse(large.contains('\uFFFD'))
        assertTrue(large.toByteArray().size <= 8192)
    }

    private inner class Fixture(val published: PersonalTeamBinding = binding) {
        var active = true
        var admitted = true
        var lostStart = false
        var lostDelivery = false
        var offline = false
        var lostPause = false
        var lostContinue = false
        var clock = 1_000_000L
        var paused: JSONObject? = null
        var status = "waiting"
        var outcome = "done"
        var returnedTarget = "targetid"
        var polls = true
        var elapsed = { System.nanoTime() / 1_000_000 }
        val throttle = PersonalTeamHostThrottle { elapsed() }
        var intercept: (String, JSONObject) -> JSONObject? = { _, _ -> null }
        var stopOnRead = false
        var stopAfter: String? = null
        var loseCancellation = false
        var sourceChanged = false
        var canceled = false
        var loseOffer = false
        var reads = 0
        var runs = 0
        var permit: String? = null
        var response: suspend () -> String = { """{"text":"Answer"}""" }
        val calls = mutableListOf<Triple<String, JSONObject, String>>()
        val completions get() = calls.filter { it.first == "completeTask" }.map { it.second }
        val task = JSONObject("""{"taskId":"tasktest","conversationId":"convo_id","sharedBotId":"sharedid","requester":{"uid":"member","generation":5},"state":"queued","epoch":0,"messageId":"msg_test","messageSeq":4}""")
        val owner = JSONObject("""{"uid":"owner","generation":4}""")
        val deployment = binding.hostFields().put("revision", binding.revision).put("sharedBotId", binding.sharedBotId)
            .put("instanceId", binding.projectId).put("definitionDigest", binding.definitionDigest)
            .put("enabled", true).put("owner", owner).put("executionVersion", 2)
            .put("capabilities", JSONObject("""{"writeOperations":false,"delegation":true}""")
                .put("durableWait", published.durableWait))
        val grant = JSONObject().put("kind", "persona").put("grantId", binding.grantId)
            .put("resourceId", binding.resourceId).put("revision", binding.resourceRevision)
            .put("digest", binding.personaDigest).put("publisher", owner)
        val message = JSONObject("""{"id":"msg_test","seq":4,"kind":"text","changeSeq":5,"author":{"kind":"user","uid":"member"},"taskIds":["tasktest"],"text":"Question","extra":"private-metadata"}""")
        val messages = JSONArray().put(message)
        var kind = "group"
        var voiceInput: String? = null
        val inputs = JSONArray().put(grant)
        var lastPrompt = ""
        var lastOffers = ""
        var validations = 0

        fun context(started: Boolean): JSONObject {
            val row = JSONObject(task.toString())
            listOf("round", "roundTier", "addressed").forEach { row.remove(it) }
            if (started) row.put("state", "running").put("epoch", if (paused == null) 1 else 2)
                .put("deadline", clock + 300_000)
            else if (paused != null) row.put("epoch", 1)
            return JSONObject().put("task", row).put("inputs", inputs).put("deployment", deployment)
                .put("voiceInput", voiceInput).put("conversationKind", kind).put("sourceLastChangeSeq", 5).put("messageId", "msg_test").put("messageSeq", 4)
                .apply { if (paused != null && !started) put("wait", answer()) }
                .put("delegates", if (loseOffer && validations > 1) JSONArray() else
                    JSONArray("""[{"sharedBotId":"targetid","name":"Allowed"},{"sharedBotId":"another","name":"Blocked"}]"""))
        }

        fun answer() = JSONObject().put("waitId", paused!!.getString("waitId"))
            .put("delegation", JSONObject().put("targetBotId", returnedTarget).put("outcome", outcome)
                .put("text", "child answer").put("targetName", "private label").put("code", "private code"))

        var decide: BotDecisionCall? = null
        var speech: BotSpeechCall? = null
        fun host(store: PersonalTeamCheckpoints? = null, once: Boolean = false) =
            PersonalTeamHostRunner(published, { active }, { action, payload, id ->
            calls.add(Triple(action, payload, id))
            intercept(action, payload)?.let { return@PersonalTeamHostRunner it }
            if (stopAfter == action) polls = false
            if (offline && action != "heartbeatDeployment") throw IOException("offline")
            if (action == "cancelTask") {
                assertEquals("""{"taskId":"tasktest"}""", payload.toString())
                if (loseCancellation) throw IOException()
                if (status != "running") status = "cancelled"
                return@PersonalTeamHostRunner JSONObject().put("taskId", "tasktest").put("state", status)
            }
            assertEquals("hosttest", payload.getString("hostId"))
            assertEquals("deployid", payload.getString("deploymentId"))
            assertEquals(2, payload.getInt("accountEpoch"))
            if (payload.has("permitId")) assertEquals(permit, payload.getString("permitId"))
            when (action) {
                "heartbeatDeployment" -> {
                    assertFalse(payload.has("order"))
                    assertFalse(payload.getBoolean("chatSchedules"))
                    JSONObject().put("now", clock).put("onlineUntil", clock + 90_000)
                }
                "listHostTasks" -> JSONObject().put("tasks", if (permit == null) JSONArray().put(task) else JSONArray())
                "prepareTask" -> context(false)
                "startTask" -> {
                    assertEquals(5, payload.getInt("expectedLastChangeSeq"))
                    assertEquals(4, payload.getInt("expectedMessageSeq"))
                    permit = binding.hostPermit("tasktest", payload.getString("permitNonce"))
                    if (lostStart) throw IOException()
                    context(true).put("execute", admitted).put("permitId", permit)
                }
                "validateTask" -> {
                    validations++
                    assertEquals(5, payload.getInt("expectedLastChangeSeq"))
                    context(true)
                }
                "checkTask" -> if (canceled) throw TeamMessageFailure("TASK_CANCELLED", 409) else JSONObject().put("active", true)
                "delegateTask" -> JSONObject().put("sent", true)
                "pauseTask" -> {
                    assertEquals("delegation", payload.getString("kind"))
                    assertEquals(600_000L, payload.getLong("expiresInMs"))
                    assertEquals("targetid", payload.getJSONObject("delegation").getString("target"))
                    assertEquals(1, payload.getInt("dispatchedRequests"))
                    paused = payload
                    if (lostPause) { lostPause = false; throw IOException() }
                    JSONObject().put("taskId", "tasktest").put("waitId", payload.getString("waitId"))
                        .put("state", status).put("expiresAt", clock + 600_000).put("holdsUntil", clock + 86_400_000)
                }
                "getHostTask" -> JSONObject(task.toString()).put("state", status)
                    .put("epoch", if (status == "running" && paused != null) 2 else 1).put("deadline", clock + 300_000)
                    .apply {
                        if (status == "waiting") put("wait", JSONObject().put("kind", "delegation")
                            .put("waitId", paused!!.getString("waitId"))
                            .put("delegation", JSONObject().put("sharedBotId", "targetid")))
                    }
                "detachDelegation" -> {
                    assertEquals(paused!!.getString("waitId"), payload.getString("waitId"))
                    status = "queued"
                    outcome = "detached"
                    JSONObject().put("taskId", "tasktest").put("state", status)
                }
                "continueTask" -> {
                    if (sourceChanged) throw TeamMessageFailure("SOURCE_CHANGED", 409)
                    assertEquals("answer", payload.getString("reason"))
                    assertEquals(1, payload.getLong("expectedEpoch").toInt())
                    assertEquals(paused!!.getString("checkpointDigest"), payload.getString("checkpointDigest"))
                    permit = binding.hostPermit("tasktest", payload.getString("permitNonce"), 2)
                    status = "running"
                    if (lostContinue) throw IOException()
                    context(true).put("execute", true).put("permitId", permit).put("wait", answer())
                }
                "completeTask" -> {
                    if (lostDelivery && completions.size == 1) throw IOException()
                    status = "completed"
                    JSONObject().put("taskId", "tasktest").put("state", "completed")
                }
                else -> throw AssertionError(action)
            }
        }, { conversation, before ->
            reads++
            if (stopOnRead) polls = false
            assertEquals("convo_id", conversation)
            assertEquals(5L, before)
            JSONObject().put("messages", messages).put("lastChangeSeq", 5)
        }, { model, role, prompt, offers ->
            runs++
            assertEquals("provider/model", model)
            assertEquals(published.instructions, role)
            lastPrompt = prompt
            lastOffers = offers
            response()
        }, "Failed", "Delegated", store, { polls }, once, throttle, elapsed, decide, speech)

        suspend fun startWait(store: PersonalTeamCheckpoints) {
            response = { """{"delegate":{"target":"targetid","request":"Public question","expectReply":true}}""" }
            host(store, once = true).run()
            assertEquals(1, calls.count { it.first == "pauseTask" })
            assertTrue(JSONArray(lastOffers).getJSONObject(0).getBoolean("canWait"))
            assertFalse(paused!!.toString().contains("canWait"))
            assertTrue(completions.isEmpty())
            response = { """{"text":"Combined result"}""" }
        }
    }

    @Test fun rateLimitStopsDiscoveryAndAdmissionForTheEntireServerWindow() = runTest {
        for (stage in listOf("prepareTask", "startTask")) {
            val f = Fixture()
            f.elapsed = { testScheduler.currentTime }
            f.intercept = { action, _ ->
                if (action == stage) throw TeamMessageFailure("RATE_LIMITED", 429, 60_000L)
                // The second task must not be attempted in the same page either.
                if (action == "listHostTasks") JSONObject().put("tasks", JSONArray().put(f.task)
                    .put(JSONObject(f.task.toString()).put("taskId", "another"))) else null
            }
            val worker = launch { f.host().run() }
            advanceTimeBy(60_000)
            assertEquals(1, f.calls.count { it.first == "prepareTask" })
            assertEquals(1, f.calls.count { it.first == "listHostTasks" })
            assertEquals(0, f.runs)
            assertTrue(f.completions.isEmpty())
            f.intercept = { _, _ -> null }
            runCurrent()
            worker.cancelAndJoin()
            assertEquals(2, f.calls.count { it.first == "listHostTasks" })
            assertEquals(1, f.runs)
            assertFalse(f.calls.last().second.getBoolean("ready"))
        }
    }

    @Test fun workerHandoffRespectsOnlyItsOwnDeploymentCooldown() = runTest {
        val f = Fixture()
        f.elapsed = { testScheduler.currentTime }
        f.intercept = { action, _ ->
            if (action == "prepareTask") throw TeamMessageFailure("RATE_LIMITED", 429, 60_000L)
            null
        }
        val worker = launch { f.host().run() }
        advanceTimeBy(10_000)
        worker.cancelAndJoin()
        val size = f.calls.size
        f.host(once = true).run()
        assertEquals(size, f.calls.size)
        assertEquals(50_000L, f.throttle.remaining(binding.deploymentId))
        assertEquals(0L, f.throttle.remaining("other"))
        f.intercept = { _, _ -> null }
        advanceTimeBy(50_000)
        f.host(once = true).run()
        assertEquals(1, f.runs)
    }

    @Test fun serviceAndTransportErrorsBackOffButTaskConflictsDoNotBlockThePage() = runTest {
        for (error in listOf(IOException("offline"), TeamMessageFailure("UNAVAILABLE", 503))) {
            val f = Fixture()
            val attempts = mutableListOf<Long>()
            val started = testScheduler.currentTime
            f.intercept = { action, _ ->
                if (action == "prepareTask") {
                    attempts.add(testScheduler.currentTime - started)
                    throw error
                }
                null
            }
            val worker = launch { f.host().run() }
            advanceTimeBy(196_000)
            worker.cancelAndJoin()
            assertEquals(listOf(0L, 5_000L, 15_000L, 35_000L, 75_000L, 135_000L, 195_000L), attempts)
            assertEquals(0, f.runs)
        }
        val f = Fixture()
        f.intercept = { action, payload ->
            if (action == "prepareTask" && payload.getString("taskId") == "expired")
                throw TeamMessageFailure("TASK_EXPIRED", 409)
            if (action == "listHostTasks") JSONObject().put("tasks", JSONArray()
                .put(JSONObject(f.task.toString()).put("taskId", "expired")).put(f.task)) else null
        }
        f.host(once = true).run()
        assertEquals(2, f.calls.count { it.first == "prepareTask" })
        assertEquals(1, f.runs)
    }

    @Test fun stableWaitIsInspectedTwiceDuringSixIdlePolls() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant, StandardTestDispatcher(testScheduler))
        val f = Fixture(binding.copy(durableWait = true))
        f.elapsed = { testScheduler.currentTime }
        f.startWait(store)
        f.calls.clear()
        val worker = launch { f.host(store).run() }
        advanceTimeBy(60_000)
        worker.cancelAndJoin()
        assertEquals(2, f.calls.count { it.first == "getHostTask" })
        assertEquals(6, f.calls.count { it.first == "listHostTasks" })
        assertEquals(2, f.calls.count { it.first == "heartbeatDeployment" && it.second.getBoolean("ready") })
        assertEquals(1, f.runs)
    }

    @Test fun deliveryDefersIdenticalSavedResultWithoutRepeatingInference() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant, StandardTestDispatcher(testScheduler))
        val f = Fixture()
        f.elapsed = { testScheduler.currentTime }
        f.intercept = { action, _ ->
            if (action == "completeTask") throw TeamMessageFailure("RATE_LIMITED", 429, 60_000L)
            null
        }
        val worker = launch { f.host(store).run() }
        advanceTimeBy(60_000)
        assertEquals(1, f.completions.size)
        assertEquals(WaitPhase.Deliver, store.load(f.published, f.clock).single().phase)
        f.intercept = { _, _ -> null }
        runCurrent()
        worker.cancelAndJoin()
        val deliveries = f.calls.filter { it.first == "completeTask" }
        assertEquals(2, deliveries.size)
        assertEquals(deliveries.first().third, deliveries.last().third)
        assertEquals(f.completions.first().toString(), f.completions.last().toString())
        assertEquals(1, f.runs)
        assertTrue(store.load(f.published, f.clock).isEmpty())
    }

    @Test fun anExpiringWaitBypassesItsNextInspectionAndLetsTheServerDecide() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant, StandardTestDispatcher(testScheduler))
        val f = Fixture(binding.copy(durableWait = true))
        f.elapsed = { testScheduler.currentTime }
        f.startWait(store)
        f.clock += 590_001L
        f.calls.clear()
        val worker = launch { f.host(store).run() }
        advanceTimeBy(10_000)
        assertEquals(1, f.calls.count { it.first == "getHostTask" })
        assertEquals(1, f.runs)
        runCurrent()
        worker.cancelAndJoin()
        assertEquals(2, f.calls.count { it.first == "getHostTask" })
        assertEquals(1, f.calls.count { it.first == "detachDelegation" })
        assertEquals("detached", JSONObject(f.lastPrompt).getJSONObject("delegation").getString("outcome"))
        assertEquals(2, f.runs)
    }

    @Test fun queuedAnswerBypassesInspectionTimerAndDuplicateRowsWithoutSkippingPermitValidation() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant, StandardTestDispatcher(testScheduler))
        val f = Fixture(binding.copy(durableWait = true))
        f.elapsed = { testScheduler.currentTime }
        f.startWait(store)
        f.calls.clear()
        val worker = launch { f.host(store).run() }
        runCurrent()
        assertEquals(1, f.calls.count { it.first == "getHostTask" })
        f.status = "queued"
        val queued = JSONObject(f.task.toString()).put("epoch", 1).put("resume", JSONObject())
        f.intercept = { action, _ ->
            if (action == "listHostTasks") JSONObject().put("tasks", JSONArray().put(queued).put(queued)) else null
        }
        advanceTimeBy(10_001)
        worker.cancelAndJoin()
        assertEquals(1, f.calls.count { it.first == "getHostTask" })
        assertEquals(1, f.calls.count { it.first == "continueTask" })
        assertEquals(2, f.calls.count { it.first == "validateTask" })
        assertEquals(2, f.runs)
        assertEquals("Combined result", f.completions.single().getString("text"))
        assertTrue(store.load(f.published, f.clock).isEmpty())
    }

    @Test fun manyWaitingTasksDoNotDelayDiscoveryAndOneEditedAnswerIsCancelledInIsolation() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant, StandardTestDispatcher(testScheduler))
        val f = Fixture(binding.copy(durableWait = true))
        f.elapsed = { testScheduler.currentTime }
        f.startWait(store)
        val original = store.load(f.published, f.clock).single()
        repeat(10) { index ->
            val source = original.request.sourceIdentity().put("taskId", "other-$index")
            store.save(f.published, original.copy(request = PersonalTeamRequest(f.published, source), waitId = "wait-$index"))
        }
        f.calls.clear()
        f.status = "queued"
        val answer = JSONObject(f.task.toString()).put("epoch", 1).put("resume", JSONObject())
        f.intercept = { action, payload ->
            val id = payload.optString("taskId")
            when {
                action == "listHostTasks" && f.status == "queued" ->
                    JSONObject().put("tasks", JSONArray().put(answer))
                action == "continueTask" -> throw TeamMessageFailure("SOURCE_CHANGED")
                action == "getHostTask" && id.startsWith("other-") -> original.request.sourceIdentity()
                    .put("taskId", id).put("state", "waiting").put("epoch", 1)
                    .put("wait", JSONObject().put("kind", "delegation").put("waitId", "wait-" + id.substringAfter('-'))
                        .put("delegation", JSONObject().put("sharedBotId", original.target)))
                else -> null
            }
        }
        val worker = launch { f.host(store).run() }
        advanceTimeBy(29_999)
        worker.cancelAndJoin()
        assertEquals("listHostTasks", f.calls[1].first)
        assertEquals(3, f.calls.count { it.first == "listHostTasks" })
        assertEquals(1, f.calls.count { it.first == "cancelTask" })
        assertEquals(10, f.calls.count { it.first == "getHostTask" && it.second.getString("taskId").startsWith("other-") })
        assertEquals(10, store.load(f.published, f.clock).size)
        assertEquals(1, f.runs)
    }

    @Test fun privateDecisionServiceUsesOneScoreAndNeverFallsThroughToTheChatClassifier() = runTest {
        val route = BotDecisionRoute("jev", "sample", "12345678-abcd-4abc-8abc-123456789abc")
        for (available in listOf(false, true)) {
            val f = Fixture(binding.copy(autoReply = BotReplyPolicy(policy = "private rule", decision = route)))
            f.task.put("optional", true)
            var calls = 0
            f.decide = { actual, policy, kind, text, revision ->
                calls++
                assertEquals(route, actual)
                assertEquals("private rule", policy)
                assertEquals("Question", text)
                assertEquals("group", kind)
                assertEquals(5L, revision)
                if (!available) throw IOException("offline")
                0.88
            }
            f.intercept = { action, _ -> if (action in listOf("recordTriage", "declineTask")) JSONObject() else null }
            f.host(once = true).run()
            assertEquals(1, calls)
            assertEquals(if (available) 1 else 0, f.runs)
            assertEquals(if (available) "decision" else "fallback",
                f.calls.single { it.first == "recordTriage" }.second.getString("source"))
        }
    }

    @Test fun onlyPublishedApprovedVoiceJobsAreRenderedAndFailureKeepsText() = runTest {
        val voice = com.lingxi.code.project.BotVoice("voice", "system", voice = "private", rate = 1.0)
        val host = binding.copy(replyVoice = voice)
        val preset = host.voicePreference()!!.getString("preset")
        for (outcome in listOf("ready", "failed", "stale", "expired", "revoked")) {
            val f = Fixture(host)
            val job = JSONObject().put("taskId", "voice-job").put("deploymentId", host.deploymentId)
                .put("preset", if (outcome == "stale") "bad" else preset)
            var renders = 0
            f.speech = { actual, text, budget ->
                renders++
                assertEquals(voice, actual)
                assertEquals("edited after approval", text)
                assertEquals(8000L, budget)
                if (outcome == "failed") throw IOException()
                if (outcome == "revoked") f.active = false
                byteArrayOf(1, 2, 3)
            }
            f.intercept = { action, _ ->
                when (action) {
                    "listHostTasks" -> JSONObject().put("tasks", JSONArray()).put("voiceJobs", JSONArray().put(job))
                    "claimReplyVoice" -> JSONObject().put("taskId", "voice-job").put("version", "a".repeat(64))
                        .put("text", "edited after approval").put("remainingMs", if (outcome == "expired") 0 else 10000)
                    "finishReplyVoice" -> JSONObject()
                    else -> null
                }
            }
            runCatching { f.host(once = true).run() }
            val finish = f.calls.singleOrNull { it.first == "finishReplyVoice" }?.second
            assertEquals(if (outcome in setOf("stale", "expired")) 0 else 1, renders)
            if (outcome in setOf("ready", "failed")) {
                assertEquals(outcome == "ready", finish!!.has("wav"))
                assertFalse(finish.has("text") || finish.has("preset"))
                assertEquals("a".repeat(64), finish.getString("version"))
                assertEquals(f.calls.single { it.first == "claimReplyVoice" }.second.getString("attemptId"), finish.getString("attemptId"))
            } else assertNull(finish)
        }
    }

    @Test fun teamAudioPreferenceIsOpaqueAndExcludedFromGroupAndLimitedReplies() = runTest {
        val host = binding.copy(replyVoice = com.lingxi.code.project.BotVoice("follow", "system", voice = "private"))
        for (kind in listOf("group", "bot_dm", "channel")) {
            val f = Fixture(host)
            f.kind = kind
            f.voiceInput = "voice_message"
            f.host(once = true).run()
            val result = f.completions.single()
            assertEquals(kind != "group", result.has("voiceReply"))
            if (kind != "group") {
                val audio = result.getJSONObject("voiceReply")
                assertEquals("follow", audio.getString("mode"))
                assertEquals(64, audio.getString("preset").length)
                assertFalse(audio.toString().contains("private"))
            }
        }
        for (input in listOf(null, "text", "unsupported")) {
            val f = Fixture(host)
            f.kind = "channel"
            f.voiceInput = input
            f.host(once = true).run()
            assertFalse(f.completions.single().has("voiceReply"))
        }
        val limited = Fixture(host)
        limited.kind = "bot_dm"
        limited.voiceInput = "voice_message"
        limited.message.put("attachments", JSONArray().put(JSONObject()))
        limited.host(once = true).run()
        assertFalse(limited.completions.single().has("voiceReply"))
    }

    @Test fun optionalTasksNeedConsentAndWinningBidBeforeStarting() = runTest {
        for (outcome in listOf("open", "lost", "won")) {
            val f = Fixture(binding.copy(autoReply = BotReplyPolicy(keywords = "question")))
            f.task.put("optional", true).put("round", "open")
            assertTrue(runCatching { PersonalTeamRequest(binding, f.task) }.isFailure)
            f.intercept = { action, body ->
                when (action) {
                    "recordTriage" -> JSONObject()
                    "bidReply" -> {
                        assertEquals("rule", body.getString("tier"))
                        JSONObject().put("round", outcome)
                    }
                    else -> null
                }
            }
            f.host(once = true).run()
            assertEquals(1, f.calls.count { it.first == "bidReply" })
            assertEquals(outcome == "won", f.calls.any { it.first == "startTask" })
            assertEquals(if (outcome == "won") 1 else 0, f.runs)
            if (outcome == "won") assertEquals("[]", f.lastOffers)
        }
    }

    @Test fun quietHoursUseServerIsoTimeAndExplicitCallsComeFromQueue() = runTest {
        for (direct in listOf(true, false)) {
            val f = Fixture(binding.copy(autoReply = BotReplyPolicy(start = "23:00", end = "06:00", zone = "UTC")))
            f.task.put("optional", true).put("addressed", direct)
            f.message.put("createdAt", "2026-12-31T23:15:00.000Z")
            f.intercept = { action, _ -> if (action in listOf("recordTriage", "declineTask")) JSONObject() else null }
            f.host(once = true).run()
            assertEquals(if (direct) "addressed" else "quiet_hours",
                f.calls.single { it.first == "recordTriage" }.second.getString("reason"))
            assertEquals(if (direct) 1 else 0, f.runs)
        }
    }

    @Test fun promotedUncertainReplyIsHeldWithoutRepeatingTriage() = runTest {
        val f = Fixture(binding.copy(autoReply = BotReplyPolicy(approval = "uncertain")))
        f.task.put("optional", true).put("round", "promoted").put("roundTier", "may_decline")
        f.intercept = { action, _ -> if (action == "holdReply") JSONObject().put("taskId", "tasktest") else null }
        f.host(once = true).run()
        assertEquals(1, f.runs)
        assertEquals(1, f.calls.count { it.first == "holdReply" })
        assertFalse(f.calls.any { it.first in listOf("recordTriage", "bidReply", "completeTask") })
        val request = PersonalTeamRequest(f.published, f.task)
        assertEquals("holdReply", PersonalTeamRequest(f.published, request.sourceIdentity()).successAction)
    }

    @Test fun losingForegroundDuringHistoryReadDoesNotStartAModelRequest() = runTest {
        val f = Fixture()
        f.stopOnRead = true
        f.host().run()
        assertEquals(0, f.runs)
        assertFalse(f.calls.any { it.first == "startTask" })
    }

    @Test fun retryCompletedOutputAfterAnOfflineBackgroundInterval() = runTest {
        val directory = temporary.newFolder()
        val store = PersonalTeamCheckpoints(directory, grant)
        val f = Fixture(binding.copy(durableWait = true))
        f.startWait(store)
        f.status = "queued"
        f.lostDelivery = true
        f.host(store, once = true).run()
        assertEquals(WaitPhase.Deliver, store.load(f.published, f.clock).single().phase)
        f.clock += 900_000L
        f.status = "interrupted"
        f.host(PersonalTeamCheckpoints(directory, grant), once = true).run()
        assertEquals(2, f.completions.size)
        assertEquals(f.completions[0].toString(), f.completions[1].toString())
        assertEquals(2, f.runs)
    }

    @Test fun firstReplySurvivesOfflineGenerationAndRestartForBothDelegatedAndOrdinaryTasks() = runTest {
        for (durable in listOf(true, false)) for (child in listOf(true, false)) {
            val root = temporary.newFolder()
            val store = PersonalTeamCheckpoints(root, grant)
            val f = Fixture(binding.copy(durableWait = durable, delegateTo = emptyList()))
            if (child) {
                f.task.put("delegation", JSONObject().put("parentBotId", "parentid"))
                f.message.put("author", JSONObject("""{"kind":"shared_bot","sharedBotId":"parentid"}"""))
            }
            f.response = { f.offline = true; """{"text":"On time"}""" }
            f.host(store, once = true).run()
            val saved = store.load(f.published, f.clock).single()
            assertEquals(WaitPhase.Deliver, saved.phase)
            assertEquals(1L, saved.deliveryEpoch)
            assertEquals(1, f.validations)
            assertEquals("On time", saved.details.getString("text"))
            assertTrue(f.completions.isNotEmpty())
            val original = f.completions.first()
            val attempts = f.completions.size
            f.clock += 900_000L
            f.status = "interrupted"
            f.offline = false
            f.host(PersonalTeamCheckpoints(root, grant), once = true).run()
            assertEquals(1, f.runs)
            assertEquals(attempts + 1, f.completions.size)
            assertEquals(f.permit, original.getString("permitId"))
            assertEquals(original.toString(), f.completions.last().toString())
            assertEquals(1, f.calls.filter { it.first == "completeTask" }.map { it.third }.distinct().size)
            assertTrue(store.load(f.published, f.clock).isEmpty())
        }
    }

    @Test fun revokedFirstReplyOnlyClosesTheOriginalPermit() = runTest {
        val root = temporary.newFolder()
        val f = Fixture(binding.copy(delegateTo = emptyList()))
        f.response = { f.offline = true; """{"text":"Do not publish"}""" }
        f.host(PersonalTeamCheckpoints(root, grant), once = true).run()
        f.status = "running"
        f.offline = false
        f.calls.clear()
        val fresh = PersonalTeamCheckpoints(root, teamDigest("different consent"))
        f.host(fresh, once = true).run()
        assertEquals(1, f.runs)
        assertEquals(f.permit, f.completions.single().getString("permitId"))
        assertEquals("failed", f.completions.single().getString("outcome"))
        assertFalse(f.calls.any { it.second.toString().contains("Do not publish") })
        assertTrue(fresh.load(f.published, f.clock).isEmpty())
    }

    @Test fun oneChangedSourceDoesNotStarveAllOtherConversations() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant)
        val f = Fixture(binding.copy(durableWait = true))
        f.startWait(store)
        f.status = "queued"
        f.sourceChanged = true
        f.calls.clear()
        repeat(2) { f.host(store, once = true).run() }
        assertTrue(f.calls.any { it.first == "continueTask" })
        assertTrue(f.calls.any { it.first == "listHostTasks" })
        assertEquals(1, f.calls.count { it.first == "cancelTask" })
        assertEquals("cancelled", f.status)
        assertTrue(store.load(f.published, f.clock).isEmpty())
    }

    @Test fun stopAfterPreparationOrClaimPreventsAnUnstartedModelTurn() = runTest {
        for (stage in listOf("prepareTask", "startTask", "validateTask")) {
            val f = Fixture()
            f.stopAfter = stage
            f.host().run()
            assertEquals(0, f.runs)
            if (stage == "prepareTask") assertNull(f.permit)
            else assertEquals("failed", f.completions.single().getString("outcome"))
        }
    }

    @Test fun losingVisibilityDuringContinuationOnlyAllowsSettlement() = runTest {
        for (stage in listOf("prepareTask", "continueTask", "validateTask", "history")) {
            val store = PersonalTeamCheckpoints(temporary.newFolder(), grant)
            val f = Fixture(binding.copy(durableWait = true))
            f.startWait(store)
            f.status = "queued"
            f.stopAfter = stage
            f.stopOnRead = stage == "history"
            f.host(store, once = true).run()
            assertEquals(1, f.runs)
            if (stage == "prepareTask") {
                assertFalse(f.calls.any { it.first == "continueTask" })
                f.stopAfter = null
                f.polls = true
                f.host(store, once = true).run()
                assertEquals(2, f.runs)
            } else assertEquals("failed", f.completions.single().getString("outcome"))
        }
    }

    @Test fun reconsentOrRouteChangeOnlyCancelsPriorWorkAndRedactsText() = runTest {
        for (changed in listOf(
            teamConsentDigest("deployid", "account", "route", "consent-B"),
            teamConsentDigest("deployid", "account", "other", "consent-A"),
        )) {
            val root = temporary.newFolder()
            val store = PersonalTeamCheckpoints(root, grant)
            val f = Fixture(binding.copy(durableWait = true))
            f.startWait(store)
            f.status = "queued"
            f.lostContinue = true
            f.host(store, once = true).run()
            assertEquals(WaitPhase.Continue, store.load(f.published, f.clock).single().phase)
            val fresh = PersonalTeamCheckpoints(root, changed)
            f.calls.clear()
            f.loseCancellation = true
            f.host(fresh, once = true).run()
            assertEquals(1, f.runs)
            assertEquals(1, f.reads)
            assertEquals(WaitPhase.Cancel, fresh.load(f.published, f.clock).single().phase)
            assertFalse(root.walk().filter { it.isFile }.single().readText().contains("child answer"))
            f.loseCancellation = false
            f.host(fresh, once = true).run()
            assertEquals(1, f.runs)
            assertEquals("failed", f.completions.single().getString("outcome"))
            assertEquals(1, f.calls.filter { it.first == "cancelTask" }.map { it.third }.distinct().size)
            assertTrue(fresh.load(f.published, f.clock).isEmpty())
        }
    }

    @Test fun oneGrantCannotDeliverThePendingReplyOfAnother() = runTest {
        val root = temporary.newFolder()
        val store = PersonalTeamCheckpoints(root, grant)
        val f = Fixture(binding.copy(durableWait = true))
        f.startWait(store)
        f.status = "queued"
        f.lostDelivery = true
        f.host(store, once = true).run()
        assertEquals(WaitPhase.Deliver, store.load(f.published, f.clock).single().phase)
        f.calls.clear()
        f.lostDelivery = false
        val fresh = PersonalTeamCheckpoints(root, teamDigest("new consent"))
        f.host(fresh, once = true).run()
        assertEquals(2, f.runs)
        assertEquals("failed", f.completions.single().getString("outcome"))
        assertFalse(f.calls.any { it.second.toString().contains("Combined result") })
    }

    @Test fun revocationRedactsAQuestionEvenIfNoNewHostCanRun() = runTest {
        val root = temporary.newFolder()
        val f = Fixture(binding.copy(durableWait = true))
        f.lostPause = true
        f.startWait(PersonalTeamCheckpoints(root, grant))
        assertTrue(root.walk().filter { it.isFile }.single().readText().contains("Public question"))
        val withdrawn = PersonalTeamCheckpoints(root, null)
        assertEquals(WaitPhase.Cancel, withdrawn.load(f.published, 0L).single().phase)
        assertFalse(root.walk().filter { it.isFile }.single().readText().contains("Public question"))
        val original = PersonalTeamCheckpoints(root, grant)
        assertEquals(WaitPhase.Cancel, original.load(f.published, f.clock).single().phase)
    }

    @Test fun transientCancellationErrorDoesNotAbandonCleanupOrBlockDiscovery() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant)
        val f = Fixture(binding.copy(durableWait = true))
        f.startWait(store)
        f.status = "queued"
        f.sourceChanged = true
        f.loseCancellation = true
        f.calls.clear()
        f.host(store, once = true).run()
        assertEquals(WaitPhase.Cancel, store.load(f.published, f.clock).single().phase)
        assertTrue(f.calls.any { it.first == "listHostTasks" })
        f.loseCancellation = false
        f.host(store, once = true).run()
        assertTrue(store.load(f.published, f.clock).isEmpty())
        assertEquals(1, f.calls.count { it.first == "continueTask" })
        assertEquals(1, f.runs)
    }

    @Test fun retiredScopesAreSweptWithoutTouchingAnotherPublicationOrAllowingALateWriter() = runTest {
        val root = temporary.newFolder()
        val f = Fixture(binding.copy(durableWait = true))
        val other = f.published.copy(deploymentId = "replacement")
        var bindings = listOf(f.published, other)
        val store = PersonalTeamCheckpoints(root, grant, current = { it in bindings })
        f.startWait(store)
        val old = store.load(f.published, f.clock).single()
        val replacement = old.copy(request = PersonalTeamRequest(other, old.request.sourceIdentity()))
        store.save(other, replacement)
        bindings = listOf(other)
        PersonalTeamCheckpoints.pruneRetired(root, bindings)
        assertTrue(runCatching { store.save(f.published, old) }.isFailure)
        assertEquals(1, root.walk().count { it.isFile })
        assertEquals(1, store.load(other, f.clock).size)
        PersonalTeamBindings(java.io.File(root, "published.json")).load()
        assertEquals(0, root.walk().count { it.isFile })
    }

    @Test fun missingAuthorizationNeverAdvertisesAHost() = runTest {
        val f = Fixture()
        f.active = false
        f.host().run()
        assertTrue(f.calls.isEmpty())
    }

    @Test fun durableDelegationReopensAndUsesOnlyAuthorizedResult() = runTest {
        val directory = temporary.newFolder()
        val f = Fixture(binding.copy(durableWait = true))
        f.startWait(PersonalTeamCheckpoints(directory, grant))
        val waiting = PersonalTeamCheckpoints(directory, grant)
        val checkpoint = waiting.load(f.published, f.clock).single()
        assertEquals(WaitPhase.Waiting, checkpoint.phase)
        val bytes = directory.walk().filter { it.isFile }.single().readText()
        for (secret in listOf("Question", "Public question", "Published role", f.permit!!))
            assertFalse(bytes.contains(secret))
        for (other in listOf(f.published.copy(uid = "someone"), f.published.copy(teamId = "new-team"),
            f.published.copy(generation = 7), f.published.copy(projectId = "other"), f.published.copy(grantId = "another"),
            f.published.copy(profileRevision = 8), f.published.copy(deploymentId = "other"))) {
            assertTrue(waiting.load(other, f.clock).isEmpty())
            assertTrue(runCatching { waiting.save(other, checkpoint) }.isFailure)
        }
        f.host(waiting, once = true).run()
        assertEquals(1, f.runs)
        f.status = "queued"
        f.host(PersonalTeamCheckpoints(directory, grant), once = true).run()
        assertEquals(2, f.runs)
        val prompt = JSONObject(f.lastPrompt)
        assertEquals("Question", prompt.getString("request"))
        assertEquals("child answer", prompt.getJSONObject("delegation").getString("text"))
        assertFalse(f.lastPrompt.contains("private"))
        assertEquals("[]", f.lastOffers)
        assertEquals("Combined result", f.completions.single().getString("text"))
        assertTrue(waiting.load(f.published, f.clock).isEmpty())
    }

    @Test fun survivesLostPauseContinueAndDeliveryReceiptsWithoutDuplicateInference() = runTest {
        val directory = temporary.newFolder()
        val f = Fixture(binding.copy(durableWait = true))
        f.lostPause = true
        f.startWait(PersonalTeamCheckpoints(directory, grant))
        suspend fun restart() = f.host(PersonalTeamCheckpoints(directory, grant), once = true).run()
        restart()
        val pauses = f.calls.filter { it.first == "pauseTask" }
        assertEquals(2, pauses.size)
        assertEquals(1, pauses.map { it.third }.distinct().size)
        assertEquals(1, pauses.map { it.second.toString() }.distinct().size)
        f.status = "queued"
        f.lostContinue = true
        f.lostDelivery = true
        restart()
        assertEquals(1, f.runs)
        restart()
        restart()
        assertEquals(2, f.runs)
        assertEquals(1, f.calls.count { it.first == "continueTask" })
        val deliveries = f.calls.filter { it.first == "completeTask" }
        assertEquals(2, deliveries.size)
        assertEquals(1, deliveries.map { it.third }.distinct().size)
        assertEquals(1, deliveries.map { it.second.toString() }.distinct().size)
        assertTrue(PersonalTeamCheckpoints(directory, grant).load(f.published, f.clock).isEmpty())
    }

    @Test fun expiredWaitDetachesAndNonAnswersNeverExposeReplyText() = runTest {
        for (outcome in listOf("detached", "cancelled", "withheld", "failed", "refused")) {
            val store = PersonalTeamCheckpoints(temporary.newFolder(), grant)
            val f = Fixture(binding.copy(durableWait = true))
            f.startWait(store)
            if (outcome == "detached") {
                f.clock += 600_001
                f.host(store, once = true).run()
                assertEquals(1, f.calls.count { it.first == "detachDelegation" })
            } else {
                f.outcome = outcome
                f.status = "queued"
            }
            f.host(store, once = true).run()
            assertEquals(2, f.runs)
            val result = JSONObject(f.lastPrompt).getJSONObject("delegation")
            assertEquals(outcome, result.getString("outcome"))
            assertEquals(1, result.length())
        }
    }

    @Test fun cancelledWaitAndMismatchedAnswerCannotRun() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant)
        val f = Fixture(binding.copy(durableWait = true))
        f.startWait(store)
        f.status = "queued"
        f.returnedTarget = "another"
        f.host(store, once = true).run()
        assertEquals(1, f.runs)
        assertEquals(0, f.calls.count { it.first == "continueTask" })
        f.returnedTarget = "targetid"
        f.grant.put("grantId", "other")
        f.host(store, once = true).run()
        assertEquals(0, f.calls.count { it.first == "continueTask" })
        f.status = "cancelled"
        f.host(store, once = true).run()
        assertEquals(1, f.runs)
        assertTrue(f.completions.isEmpty())
        assertTrue(store.load(f.published, f.clock).isEmpty())
    }

    @Test fun legacyDeploymentStillUsesImmediateDelegation() = runTest {
        val f = Fixture()
        f.response = { """{"delegate":{"target":"targetid","request":"Ask","expectReply":true}}""" }
        f.host(once = true).run()
        assertEquals(1, f.calls.count { it.first == "delegateTask" })
        assertFalse(f.lastOffers.contains("canWait"))
        assertEquals(0, f.calls.count { it.first == "pauseTask" })
        assertEquals("Delegated", f.completions.single().getString("text"))
    }

    @Test fun interruptedContinuationNeverReissuesTheModelRequest() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val directory = temporary.newFolder()
        val store = PersonalTeamCheckpoints(directory, grant, dispatcher)
        val f = Fixture(binding.copy(durableWait = true))
        f.startWait(store)
        f.status = "queued"
        f.response = { awaitCancellation() }
        val interrupted = launch { f.host(store, once = true).run() }
        runCurrent()
        assertEquals(2, f.runs)
        interrupted.cancelAndJoin()
        assertEquals(WaitPhase.Dispatch, store.load(f.published, f.clock).single().phase)
        f.host(PersonalTeamCheckpoints(directory, grant, dispatcher), once = true).run()
        assertEquals(2, f.runs)
        assertEquals("failed", f.completions.single().getString("outcome"))
        assertTrue(store.load(f.published, f.clock).isEmpty())
    }

    @Test fun stopPollingDrainsActiveTurnButDoesNotClaimAnother() = runTest {
        val f = Fixture()
        f.response = { f.polls = false; """{"text":"Finished"}""" }
        f.host().run()
        assertEquals(1, f.calls.count { it.first == "listHostTasks" })
        assertEquals("Finished", f.completions.single().getString("text"))
        assertFalse(f.calls.last().second.getBoolean("ready"))
        val before = f.calls.size
        f.host(once = true).run()
        assertEquals(before, f.calls.size)
    }

    @Test fun explicitlyImmediateDelegationOnDurableHostDoesNotCreateAWait() = runTest {
        val store = PersonalTeamCheckpoints(temporary.newFolder(), grant)
        val f = Fixture(binding.copy(durableWait = true))
        f.response = { """{"delegate":{"target":"targetid","request":"Ask","expectReply":false}}""" }
        f.host(store, once = true).run()
        assertEquals(1, f.calls.count { it.first == "delegateTask" })
        assertTrue(store.load(f.published, f.clock).isEmpty())
        assertEquals("Delegated", f.completions.single().getString("text"))
    }

    @Test fun backgroundTurnRecognizesOnlyThePublishedRoleOrItsIsolatedClassifier() {
        val host = binding.copy(documents = listOf(TeamBotDocument(name = "guide", text = "secret", skill = true)),
            autoReply = BotReplyPolicy(policy = "Support requests only"))
        val classifier = requireNotNull(host.classificationRole)
        assertFalse(classifier.contains("secret"))
        assertTrue(host.allowsModelTurn(host.instructions, "[]"))
        assertTrue(host.allowsModelTurn(classifier, "[]"))
        assertFalse(host.allowsModelTurn(host.persona, "[]"))
        assertFalse(host.allowsModelTurn(classifier, "[{}]"))
        assertFalse(host.copy(autoReply = null).allowsModelTurn(classifier, "[]"))
        assertFalse(host.allowsModelTurn("different role", "[]"))
    }

    @Test fun restoredHostRequiresEveryGrantAndSeparatesFilesFromSkillInstructions() = runTest {
        val file = TeamBotDocument(name = "Notes", text = "Team reference")
        val skill = TeamBotDocument(name = "Format", text = "Be precise", skill = true)
        val host = binding.copy(documents = listOf(file, skill))
        fun admitted() = Fixture(host).apply {
            for ((index, doc) in host.documents.withIndex())
                inputs.put(doc.input().put("grantId", host.grantIds[index + 1]).put("publisher", owner))
        }
        val valid = admitted()
        valid.host(once = true).run()
        assertEquals(1, valid.runs)
        assertTrue(host.instructions.contains(skill.text))
        assertFalse(host.instructions.contains(file.text))
        assertFalse(valid.lastPrompt.contains(skill.text))
        assertEquals(file.text, JSONObject(valid.lastPrompt).getJSONArray("sharedFiles").getJSONObject(0).getString("text"))
        assertEquals(JSONArray(host.grantIds).toString(), valid.completions.single().getJSONArray("inputGrantIds").toString())
        for (bad in listOf(Fixture(host), admitted().apply { inputs.getJSONObject(2).put("digest", "stale") },
            admitted().apply { inputs.put(2, inputs.getJSONObject(1)) },
            admitted().apply { inputs.getJSONObject(1).put("publisher", JSONObject().put("uid", "other").put("generation", 4)) })) {
            bad.host(once = true).run()
            assertEquals(0, bad.runs)
            assertEquals(0, bad.reads)
        }
    }

    @Test fun executesOnceWithExactGrantAndSendsOnlyAuthorizedText() = runTest {
        val f = Fixture()
        f.lostStart = true
        f.lostDelivery = true
        val worker = launch { f.host().run() }
        advanceTimeBy(1_000)
        worker.cancelAndJoin()
        assertEquals(1, f.runs)
        assertEquals(2, f.validations)
        assertEquals("Question", JSONObject(f.lastPrompt).getString("request"))
        assertFalse(f.lastPrompt.contains("private-metadata"))
        assertFalse(f.lastPrompt.contains("member"))
        val result = f.completions.first()
        assertEquals("completed", result.getString("outcome"))
        assertEquals("Answer", result.getString("text"))
        assertEquals("granttest", result.getJSONArray("inputGrantIds").getString(0))
        assertEquals("published_inputs", result.getJSONObject("outputAudience").getString("mode"))
        assertEquals(2, f.completions.size)
        assertEquals(1, f.calls.filter { it.first == "completeTask" }.distinct().size)
        assertFalse(f.calls.last().second.getBoolean("ready"))
    }

    @Test fun rejectsCrossDeploymentOrUnpublishedGrantsBeforeReading() = runTest {
        for (f in listOf(
            Fixture().apply { deployment.put("instanceId", "wrong") },
            Fixture().apply { deployment.put("definitionDigest", "stale") },
            Fixture().apply { grant.put("digest", "another") },
            Fixture().apply { grant.put("grantId", "other") },
            Fixture().apply { task.put("sharedBotId", "different") },
            Fixture().apply { task.put("delegation", JSONObject().put("parentBotId", "forbidden")) },
        )) {
            val worker = launch { f.host().run() }
            runCurrent()
            worker.cancelAndJoin()
            assertEquals(0, f.reads)
            assertEquals(0, f.runs)
            assertTrue(f.completions.isEmpty())
        }
    }

    @Test fun ignoresRecallsEditsMismatchedAuthorsAndDeniedClaims() = runTest {
        for (f in listOf(
            Fixture().apply { message.put("recalled", true) },
            Fixture().apply { message.put("changeSeq", 6) },
            Fixture().apply { message.getJSONObject("author").put("uid", "another") },
            Fixture().apply { message.put("seq", 3) },
            Fixture().apply { admitted = false },
        )) {
            val worker = launch { f.host().run() }
            runCurrent()
            worker.cancelAndJoin()
            assertEquals(0, f.runs)
            assertTrue(f.completions.isEmpty())
        }
    }

    @Test fun delegatesOnlyToCurrentIntersectionAndAcceptsListedChildRequest() = runTest {
        for (revoked in listOf(false, true)) {
            val f = Fixture()
            f.task.put("delegation", JSONObject().put("parentBotId", "parentid"))
            f.message.put("author", JSONObject("""{"kind":"shared_bot","sharedBotId":"parentid"}"""))
            f.response = { """{"delegate":{"target":"targetid","request":"Public question"}}""" }
            f.loseOffer = revoked
            val worker = launch { f.host().run() }
            runCurrent()
            worker.cancelAndJoin()
            assertEquals(1, f.runs)
            assertEquals(1, JSONArray(f.lastOffers).length())
            assertFalse(f.lastOffers.contains("Blocked"))
            val calls = f.calls.filter { it.first == "delegateTask" }
            assertEquals(if (revoked) 0 else 1, calls.size)
            assertEquals(if (revoked) "Failed" else "Delegated", f.completions.single().getString("text"))
            if (!revoked) assertEquals("Public question", calls.single().second.getString("request"))
        }
    }

    @Test fun onlyIncludesAdjacentSelfAndRequesterInBotDirectMessages() {
        val f = Fixture()
        val history = JSONArray("""[
            {"seq":1,"kind":"text","changeSeq":1,"author":{"kind":"user","uid":"member"},"text":"outside"},
            {"seq":2,"kind":"text","changeSeq":2,"author":{"kind":"user","uid":"another"},"text":"other"},
            {"seq":3,"kind":"text","changeSeq":3,"author":{"kind":"shared_bot","sharedBotId":"sharedid"},"text":"prior"}
        ]""").put(f.message)
        val page = JSONObject().put("lastChangeSeq", 5).put("messages", history)
        val request = PersonalTeamRequest(binding, f.task)
        val dm = request.prompt(page, "bot_dm", 5)
        assertFalse(dm.contains("outside"))
        assertFalse(dm.contains("other"))
        assertTrue(dm.contains("prior"))
        assertFalse(request.prompt(page, "channel", 5).contains("prior"))
        assertFalse(request.prompt(page, "group", 5).contains("prior"))
    }

    @Test fun renewsDuringInferenceAndStopsImmediatelyOnCancellation() = runTest {
        for (remote in listOf(false, true)) {
            val f = Fixture()
            var stopped = false
            f.response = { try { awaitCancellation() } finally { stopped = true } }
            val worker = launch { f.host().run() }
            advanceTimeBy(31_000)
            assertEquals(2, f.calls.count { it.first == "heartbeatDeployment" && it.second.getBoolean("ready") })
            if (remote) {
                f.canceled = true
                advanceTimeBy(4_000)
                assertTrue(stopped)
            }
            worker.cancelAndJoin()
            assertTrue(stopped)
            assertEquals("failed", f.completions.single().getString("outcome"))
            assertFalse(f.calls.last().second.getBoolean("ready"))
        }
    }

    @Test fun neverPublishesModelTextAfterGrantRevocationOrFailure() = runTest {
        for (f in listOf(
            Fixture().apply { response = { active = false; """{"text":"private"}""" } },
            Fixture().apply { response = { throw IllegalStateException("private token") } },
        )) {
            val worker = launch { f.host().run() }
            runCurrent()
            worker.cancelAndJoin()
            assertEquals("Failed", f.completions.single().getString("text"))
            assertFalse(f.completions.single().toString().contains("private"))
        }
    }
}
