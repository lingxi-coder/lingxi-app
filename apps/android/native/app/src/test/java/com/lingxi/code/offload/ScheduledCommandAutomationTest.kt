package com.lingxi.code.offload

import com.lingxi.code.bindings.runtime.CronTaskDto
import com.lingxi.code.cron.CronAutomation
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ScheduledCommandAutomationTest {
    @Test
    fun requiresModeAndRetainsItsScheduledOwner() {
        assertNull(scheduledCommandAutomation(null, "provider/model", "global"))
        assertNull(scheduledCommandAutomation("unknown", "provider/model", "global"))
        assertNull(scheduledCommandAutomation("chat", null, "global"))
        assertNull(scheduledCommandAutomation("chat", "  ", "global"))
        val global = requireNotNull(scheduledCommandAutomation("chat", " provider/model ", "global"))
        assertEquals("chat", global.sessionMode)
        assertEquals("scheduled", global.sessionScopeKey)
        assertEquals("provider/model", global.model)
        val project = requireNotNull(scheduledCommandAutomation("code", "provider/other", "project-a"))
        assertEquals("code", project.sessionMode)
        assertEquals("project.project-a", project.sessionScopeKey)
        assertEquals("provider/other", project.model)
    }

    @Test
    fun commandPassesExplicitModeModelAndOwnerToCreateAndRejectsMissingValues() = runTest {
        val calls = mutableListOf<Pair<String, CronAutomation>>()
        val cutoffs = mutableListOf<Long?>()
        val create: suspend (String, String, String, Boolean, CronAutomation, Long?) -> CronTaskDto =
            { scope, cron, prompt, recurring, automation, end ->
                calls += scope to automation
                cutoffs += end
                CronTaskDto(automation.json, "task", cron, prompt, 0uL, null, recurring, null, "", true, null, end?.toULong())
            }
        fun arguments(vararg extra: String) = listOf("--cron", "0 9 * * *", "--prompt", "hello") + extra

        assertEquals(NativeOffloadResult.EXIT_SUCCESS,
            executeScheduledCreate(arguments("--mode", "chat", "--model", "provider/chat"), create).exitCode)
        assertEquals(NativeOffloadResult.EXIT_SUCCESS,
            executeScheduledCreate(arguments("--mode", "code", "--model", "provider/code", "--scope", "project-a",
                "--expires-at-ms", "4102444800123"), create).exitCode)
        assertEquals(listOf(null, 4102444800123L), cutoffs)
        assertEquals(listOf("global", "project-a"), calls.map { it.first })
        assertEquals(listOf("chat", "code"), calls.map { it.second.sessionMode })
        assertEquals(listOf("provider/chat", "provider/code"), calls.map { it.second.model })
        assertEquals(listOf("scheduled", "project.project-a"), calls.map { it.second.sessionScopeKey })

        for (extra in listOf(
            listOf("--model", "provider/chat"),
            listOf("--mode", "", "--model", "provider/chat"),
            listOf("--mode", "chat"),
            listOf("--mode", "chat", "--model", "  "),
            listOf("--mode", "chat", "--model", "provider/chat", "--expires-at-ms", "0"),
            listOf("--mode", "chat", "--model", "provider/chat", "--expires-at-ms", "invalid"),
        )) {
            assertEquals(NativeOffloadResult.EXIT_USAGE, executeScheduledCreate(arguments(*extra.toTypedArray()), create).exitCode)
        }
        assertEquals(2, calls.size)
    }
}
