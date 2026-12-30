package com.lingxi.code.cron

import com.lingxi.code.bindings.client.ReasoningSelectionDto
import org.json.JSONObject
import com.lingxi.code.model.persistenceKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CronAutomationTest {
    @Test fun expirySuggestionsCountOverlapsAndKeepNonMinuteFields() {
        assertEquals(CronTimingAdvice(1, "*/15 0-20 * * 1-5"), CronTimingAdvice.forSchedule("*/5 0-20 * * 1-5", true))
        assertEquals(CronTimingAdvice(7, null), CronTimingAdvice.forSchedule("*/15,0,15 * * * *", true))
        assertEquals("*/15 * * * MON", CronTimingAdvice.forSchedule("0/5 * * * MON", true)?.slower)
        assertEquals(null, CronTimingAdvice.forSchedule("*/0 * * * *", true))
        assertEquals(null, CronTimingAdvice.forSchedule("* * * * *", false))
        assertEquals(null, CronTimingAdvice.forSchedule("0 8 * * 1", true))
    }

    @Test fun expiryIsExclusiveAndNoExpiryRemainsUnbounded() {
        val unbounded = com.lingxi.code.bindings.runtime.CronTaskDto(
            CronAutomation.defaults("model").json, "id", "0 8 * * *", "Check", 0uL, null, true, null, "", true, null, null,
        )
        assertTrue(unbounded.isActive())
        val task = unbounded.copy(expiresAtMs = 1234uL)
        assertFalse(task.isExpired(1233))
        assertTrue(task.isExpired(1234))
        assertFalse(task.isActive())
    }

    @Test fun onlyCurrentTaskMetadataCanBeOpened() {
        val task = com.lingxi.code.bindings.runtime.CronTaskDto(
            CronAutomation.defaults("provider/model").json, "id", "0 8 * * *", "Check", 0uL, null, true, null, "", true, null, null,
        )
        assertEquals("provider/model", CronAutomation.from(task).model)
        for (raw in listOf(null, "{}", """{"version":1}""", """{"version":2}""")) {
            assertTrue(runCatching { CronAutomation.from(task.copy(automationJson = raw)) }.isFailure)
        }
    }

    @Test fun scheduledProjectCatalogRespectsDefaultAndAccountEligibility() {
        val scoped = com.lingxi.code.model.EngineModelState(
            available = listOf("a/nested/model", "b/nested/model"), active = "b/nested/model",
        )
        assertEquals(scoped, cronProjectCatalog(scoped, null))
        val allowed = cronProjectCatalog(scoped, listOf("a/nested/model", "c/custom"))
        assertEquals(listOf("a/nested/model", "c/custom"), allowed.available)
        assertEquals("", allowed.active)
        assertEquals(emptyList<String>(), cronProjectCatalog(scoped, emptyList()).available)
    }

    @Test
    fun projectModelsHonorHostEligibilityAndKeepProviderBindingsDistinct() {
        val state = com.lingxi.code.settings.decodeProviderAccounts("""{
            "storeScope":"a","configRevision":1,"accounts":[
                {"accountId":"id","providerId":"p","displayName":"P","authKind":"api_key",
                 "credentialRef":{"storeScope":"a","secretRef":"acct.id"},"executionBindingId":"a","enabled":true,"userPriority":0,"identityGeneration":1}
            ],"modelAvailability":[
                {"providerId":"p","executionBindingId":"a","modelId":"shared","eligibleAccountIds":["id"]},
                {"providerId":"p","executionBindingId":"a","modelId":"shared","eligibleAccountIds":["id"]},
                {"providerId":"p","executionBindingId":"b","modelId":"shared","eligibleAccountIds":["id"]},
                {"providerId":"p","executionBindingId":"b","modelId":"blocked","eligibleAccountIds":[]}
            ]
        }""")
        assertEquals(listOf("a/shared", "b/shared"), cronProjectModels(state))
        assertEquals(emptyList<String>(), cronProjectModels(state.copy(modelAvailability = emptyList())))
        assertEquals(null, cronProjectModels(state.copy(accounts = emptyList())))
        assertEquals(null, cronProjectModels(state.copy(loaded = false)))
    }

    @Test fun unknownOutcomeIsTerminalAndEligibleForFailureNotifications() {
        assertTrue(CronRunStatus.OutcomeUnknown.isTerminal)
        assertTrue(shouldNotifyCronRun("failed", CronRunStatus.OutcomeUnknown))
    }
    @Test
    fun defaultsCaptureQualifiedModelAndAutomaticReasoning() {
        val config = CronAutomation.defaults("provider/model")
        assertEquals("provider/model", config.model)
        assertEquals("active", config.status)
        assertEquals("new_session", config.runMode)
        assertEquals("all", config.notificationPolicy)
        assertEquals("automatic", JSONObject(config.reasoningJson).getString("type"))
    }

    @Test
    fun reasoningKeepsProviderSpecificLevelAndTokenBudget() {
        val config = CronAutomation.defaults("provider/model")
            .withReasoning(ReasoningSelectionDto.Level("high"))
        assertEquals("high", JSONObject(config.reasoningJson).getString("id"))
        val budget = config.withReasoning(ReasoningSelectionDto.TokenBudget(8192uL))
        assertEquals(8192, JSONObject(budget.reasoningJson).getInt("tokens"))
    }

    @Test
    fun changingModelKeepsCompatibleReasoningOtherwiseUsesTheTypedDefault() {
        val high = ReasoningSelectionDto.Level("high")
        val budget = ReasoningSelectionDto.TokenBudget(8192uL)
        val original = CronAutomation.defaults("a").withReasoning(high).change("notificationPolicy", "failed")
        val compatible = original.selectingModel("b", listOf(high), budget)
        assertEquals("b", compatible.model)
        assertEquals(original.reasoningJson, compatible.reasoningJson)
        val reset = compatible.selectingModel("c", listOf(budget), budget)
        assertEquals(reasoningJson(budget).toString(), reset.reasoningJson)
        assertEquals("failed", reset.notificationPolicy)
        assertEquals(reset, reset.selectingModel("c", emptyList(), ReasoningSelectionDto.Automatic))
    }

    @Test
    fun pauseAndResumeKeepRunHistoryAndOwnerWithoutReactivatingCompletedTasks() {
        val config = CronAutomation("""{"version":2,"status":"active","runMode":"task_session","ownedSessionId":"abc","runs":[{"id":"done"}]}""")
        assertTrue(config.usesSession("abc"))
        val uuid = "7a9bccc8-22a6-474e-a8e8-deca0f6604a0"
        val archived = config.change("ownedSessionId", uuid.uppercase())
        assertTrue(archived.usesSession(uuid))
        assertFalse(archived.change("runMode", "selected_session").usesSession(uuid))
        assertFalse(archived.change("runMode", "new_session").usesSession(uuid))
        assertFalse(config.usesSession("other"))
        val paused = requireNotNull(config.withPauseState(true, "archived"))
        assertEquals("paused", paused.status)
        assertEquals("archived", paused.statusReason)
        assertEquals(null, paused.withPauseState(true))
        val resumed = requireNotNull(paused.withPauseState(false))
        assertEquals("active", resumed.status)
        assertEquals(null, resumed.statusReason)
        assertTrue(resumed.usesSession("abc"))
        assertEquals("done", JSONObject(resumed.json).getJSONArray("runs").getJSONObject(0).getString("id"))
        assertEquals(null, paused.change("status", "completed").withPauseState(false))
        assertEquals(null, paused.change("version", 3).withPauseState(false))
    }

    @Test
    fun runDeepLinkRemainsReachableOutsideRecentHistory() {
        val history = (1..80).map { CronRunRecord("run-$it", "task", "global", null, "", "", 0L, 0L) }
        assertEquals(history.take(50), history.visibleCronHistory(null))
        assertEquals(history.take(50), history.visibleCronHistory("run-50"))
        val linked = history.visibleCronHistory("run-80")
        assertEquals("run-80", linked.first().runId)
        assertEquals(50, linked.size)
        assertEquals(history.take(50), history.visibleCronHistory("missing"))
    }

    @Test
    fun taskFilterFindsTrimmedCronExpressionsInTheSelectedStatus() {
        val task = AndroidCronTask(
            com.lingxi.code.bindings.runtime.CronTaskDto(
                CronAutomation.defaults("model").change("status", "paused").change("name", "Check").json,
                "id", "30 8 * * 1-5", "Summarize", 0uL, null, true, null, "", true, null, null,
            ),
            CronScope("p", "p", "Workspace", "/project", "/workspace"),
            CronSchedulingMode.Exact,
        )
        assertTrue(task.matchesFilter("all", "  30 8 * * 1-5  "))
        assertTrue(task.matchesFilter("paused", "CHECK"))
        assertTrue(task.matchesFilter("paused", "workspace"))
        assertFalse(task.matchesFilter("active", "30 8"))
        assertFalse(task.matchesFilter("all", "30 9"))
    }

    @Test
    fun copyingDoesNotContinueTheOriginalSession() {
        val original = CronAutomation("""{"version":2,"status":"completed","runMode":"task_session","ownedSessionId":"old","ownedSessionTranscriptPath":"/guest/owned","ownedSessionMode":"chat","ownedSessionScopeKey":"global","targetSessionId":"selected","targetSessionTranscriptPath":"/guest/exact","targetSessionMode":"chat","targetSessionScopeKey":"global","model":"provider/model","name":"Daily brief"}""")
        val copy = original.copied()
        assertEquals("active", copy.status)
        assertEquals("new_session", copy.runMode)
        assertEquals("Daily brief", copy.name)
        assertEquals("provider/model", copy.model)
        assertFalse(JSONObject(copy.json).has("ownedSessionId"))
        assertFalse(JSONObject(copy.json).has("ownedSessionTranscriptPath"))
        assertFalse(JSONObject(copy.json).has("ownedSessionMode"))
        assertFalse(JSONObject(copy.json).has("ownedSessionScopeKey"))
        assertFalse(JSONObject(copy.json).has("targetSessionId"))
        assertFalse(JSONObject(copy.json).has("targetSessionTranscriptPath"))
        assertFalse(JSONObject(copy.json).has("targetSessionMode"))
        assertFalse(JSONObject(copy.json).has("targetSessionScopeKey"))
        val edit = JSONObject(original.change("name", "Updated").json)
        assertEquals("old", edit.getString("ownedSessionId"))
        assertEquals("/guest/owned", edit.getString("ownedSessionTranscriptPath"))
        assertEquals("chat", edit.getString("ownedSessionMode"))
        assertEquals("global", edit.getString("ownedSessionScopeKey"))
    }
    @Test
    fun failureNotificationsExcludeSuccessAndPauseCancellation() {
        org.junit.Assert.assertTrue(shouldNotifyCronRun("failed", CronRunStatus.Failed))
        org.junit.Assert.assertTrue(shouldNotifyCronRun("failed", CronRunStatus.Interrupted))
        assertFalse(shouldNotifyCronRun("failed", CronRunStatus.Succeeded))
        assertFalse(shouldNotifyCronRun("failed", CronRunStatus.Cancelled))
        assertFalse(shouldNotifyCronRun("none", CronRunStatus.Failed))
        assertFalse(shouldNotifyCronRun("all", CronRunStatus.Running))
    }

    @Test
    fun scheduledResultRoutesToManagedScopeInsteadOfGlobalRoot() {
        val scope = com.lingxi.code.model.ConversationScope.Scheduled
        assertEquals("scheduled", scope.persistenceKey())
        assertEquals(scope, com.lingxi.code.model.conversationScopeFromKey("scheduled"))
        org.junit.Assert.assertNotEquals(scope, com.lingxi.code.model.conversationScopeFromKey("global"))
    }

    @Test
    fun completedNativeRunRecoversEvenWhenTaskHasNoNextOccurrence() {
        val config = CronAutomation("""{"version":2,"status":"completed","runs":[{"scheduledAt":1000,"finishedAt":1200,"status":"succeeded","model":"provider/actual","sessionId":"result-session","summary":"done"}]}""")
        val record = CronRunRecord("host-run", "task", "global", null, "None", "prompt", 1000, 1001, status = CronRunStatus.Running)
        val recovered = config.terminalFor(record)!!
        assertEquals(CronRunStatus.Succeeded, recovered.status)
        assertEquals("provider/actual", recovered.model)
        assertEquals("result-session", recovered.sessionId)
        assertEquals(1200L, recovered.finishedAtMs)
        org.junit.Assert.assertNull(config.terminalFor(record.copy(scheduledAtMs = 2000)))
        org.junit.Assert.assertNull(config.terminalFor(record.copy(manual = true, triggeredAtMs = 2000)))
    }

    @Test
    fun manualIdentityMatchesHostOccurrenceRatherThanLaterNativeTimestamp() {
        val config = CronAutomation("""{"version":2,"runs":[
            {"scheduledAt":1100,"manualOccurrenceAt":1000,"status":"succeeded","sessionId":"correct"},
            {"scheduledAt":2100,"manualOccurrenceAt":2000,"status":"failed","sessionId":"other-manual"}
        ]}""")
        val record = CronRunRecord("host-run", "task", "global", null, "None", "prompt", 1000, 1000, manual = true)
        assertEquals("correct", config.terminalFor(record)?.sessionId)
        assertEquals("other-manual", config.terminalFor(record.copy(scheduledAtMs = 2000))?.sessionId)
        org.junit.Assert.assertNull(config.terminalFor(record.copy(scheduledAtMs = 3000)))
        org.junit.Assert.assertNull(config.terminalFor(record.copy(manual = false, scheduledAtMs = 1100)))
    }

    @Test
    fun manualJournalRequiresExactHostOccurrence() {
        val missing = CronAutomation("""{"version":2,"runs":[{"scheduledAt":1100,"status":"succeeded","sessionId":"missing-marker"}]}""")
        val record = CronRunRecord("host-run", "task", "global", null, "None", "prompt", 1000, 1000, manual = true)
        org.junit.Assert.assertNull(missing.terminalFor(record))
        val mismatched = CronAutomation("""{"version":2,"runs":[{"scheduledAt":1100,"manualOccurrenceAt":999,"status":"succeeded","sessionId":"unrelated"}]}""")
        org.junit.Assert.assertNull(mismatched.terminalFor(record))
        val roundTrip = mismatched.change("name", "Edited task")
        assertEquals(999L, JSONObject(roundTrip.json).getJSONArray("runs").getJSONObject(0).getLong("manualOccurrenceAt"))
    }

    @Test
    fun aScheduledJournalEntryNeverClosesOutAParkedManualRun() {
        val config = CronAutomation("""{"version":2,"runs":[
            {"id":"task-1700000060","scheduledAt":1100,"status":"succeeded","sessionId":"scheduled-session","summary":"scheduled"}
        ]}""")
        val parked = CronRunRecord("host-run", "task", "global", null, "None", "prompt", 1000, 1000,
            status = CronRunStatus.Running, manual = true)
        org.junit.Assert.assertNull(
            "the scheduled occurrence's result must not be attributed to Run now",
            config.terminalFor(parked),
        )
        // …while the task's own scheduled record still recovers from it.
        val scheduled = parked.copy(manual = false, scheduledAtMs = 1100)
        assertEquals("scheduled-session", config.terminalFor(scheduled)?.sessionId)
        // A malformed manual receipt has no usable occurrence identity.
        val manualEntry = CronAutomation("""{"version":2,"runs":[
            {"id":"task-manual-1700000000-ab","scheduledAt":1100,"status":"succeeded","sessionId":"manual-session"}
        ]}""")
        org.junit.Assert.assertNull(manualEntry.terminalFor(parked))
        org.junit.Assert.assertNull(manualEntry.terminalFor(scheduled))
    }

    @Test
    fun nativeReasoningFieldOrderStillSelectsTheSamePickerOption() {
        val native = CronAutomation("""{"version":2,"reasoning":{"id":"high","type":"level"}}""")
        val picker = CronAutomation.defaults("provider/model").withReasoning(ReasoningSelectionDto.Level("high"))
        assertEquals(picker.reasoningJson, native.reasoningJson)
        assertEquals("High", native.reasoningLabel)
    }

}
