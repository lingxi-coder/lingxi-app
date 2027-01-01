package com.lingxi.code.bots

import com.lingxi.code.bindings.runtime.CronTaskDto
import com.lingxi.code.cron.AndroidCronRepositoryState
import com.lingxi.code.cron.AndroidCronTask
import com.lingxi.code.cron.CronAutomation
import com.lingxi.code.cron.CronPageRoute
import com.lingxi.code.cron.CronSchedulingMode
import com.lingxi.code.cron.CronScope
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.TabShellState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PersonalBotSchedulesTest {
    private fun owner(id: String) = CronScope(id, id, "Writer", "/local/$id", "/workspace/$id", id)
    private fun task(scope: CronScope, id: String) = AndroidCronTask(
        CronTaskDto(CronAutomation.defaults("model").json, id, "0 8 * * *", "Check", 0uL, null, true,
            null, "Every morning", true, null, null),
        scope, CronSchedulingMode.Exact,
    )
    private val bot = owner("bot")
    private val other = owner("other")
    private val state = AndroidCronRepositoryState(loading = false, scopes = listOf(bot, other),
        tasks = listOf(task(other, "shared"), task(bot, "shared"), task(bot, "next"), task(other, "private")))

    @Test fun existingSchedulesRetainTheExactOwnerAndDoNotBecomeNewDrafts() {
        val shell = TabShellState(AppTab.Bots)
        shell.requestPersonalBot("bot", scheduleTaskId = "shared")
        val request = requireNotNull(shell.personalBotRequest)
        assertTrue(request.schedule)
        assertNull(request.sessionId)
        assertEquals(listOf("shared", "next"), state.botSchedules("bot")?.map { it.task.id })
        assertEquals(CronPageRoute.Task("bot:shared"), personalBotScheduleRoute(request.projectId, request.scheduleTaskId, state))
        assertNull(personalBotScheduleRoute("bot", "private", state))
        val deleted = state.copy(tasks = listOf(task(other, "shared")))
        assertEquals(emptyList<AndroidCronTask>(), deleted.botSchedules("bot"))
        assertNull(personalBotScheduleRoute("bot", "shared", deleted))
        assertNull(personalBotScheduleRoute("bot", "", deleted))
        assertEquals(CronPageRoute.New("", "bot"), personalBotScheduleRoute("bot", null, deleted))
        shell.openRemoteBots()
        assertNull(shell.personalBotRequest)
    }

    @Test fun missingAmbiguousAndInaccessibleBotStoresFailClosed() {
        assertEquals(2, state.copy(incompleteScopes = setOf("other")).botSchedules("bot")?.size)
        for (changed in listOf(
            state.copy(scopes = listOf(other)),
            state.copy(scopes = listOf(bot, bot)),
            state.copy(scopes = listOf(bot.copy(personalBotProjectId = null))),
            state.copy(scopes = listOf(bot.copy(projectId = "other"))),
            state.copy(tasks = listOf(task(bot.copy(personalBotProjectId = "other"), "shared"))),
            state.copy(tasks = state.tasks + task(bot, "shared")),
            state.copy(incompleteScopes = setOf("bot")),
            state.copy(errorMessage = "storage unavailable"),
        )) {
            assertNull(changed.botSchedules("bot"))
            assertNull(personalBotScheduleRoute("bot", "shared", changed))
        }
    }
}
