package com.lingxi.code.conversation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ShellToolCardStateTest {
    @Test fun longOutputAliasesAndMalformedCompatibility() {
        val output = "result\\n".repeat(5000)
        val nested = shellFinished("long", """{"error":"outer","data":{"stdout":"$output","interrupted":true,"code":9,"elapsed_ms":41}}""", false)
        assertEquals("result\n".repeat(5000), nested.stdout)
        assertEquals("outer", nested.stderr)
        assertEquals(ShellToolStatus.Cancelled, nested.status)
        assertEquals(41L, nested.elapsedMs)
        assertEquals(9, nested.exitCode)
        assertEquals("short", shellFinished("partial", """partial "stdout":"short" """, false).stdout)
    }

    @Test
    fun startParsesCommandAndCwd() {
        val update = shellStarted(
            id = "task-1",
            inputJson = """{"command":"printf hello","cwd":"/home/lingxi/lingxi"}""",
        )

        assertEquals("task-1", update.taskId)
        assertEquals("printf hello", update.command)
        assertEquals("/home/lingxi/lingxi", update.cwd)
    }

    @Test
    fun finishKeepsStreamsSeparateAndReportsExitStatus() {
        val update = shellFinished(
            id = "task-1",
            resultJson = """
                {"exit_code":7,"stdout":"out\n","stderr":"err\n","timed_out":false}
            """.trimIndent(),
            isError = false,
        )

        assertEquals("out\n", update.stdout)
        assertEquals("err\n", update.stderr)
        assertEquals(7, update.exitCode)
        assertEquals(ShellToolStatus.Failed, update.status)
    }

    @Test
    fun nativeFinalResultKeepsMultilineUnicodeAndItsTruncationFlag() {
        val update = shellFinished(
            id = "code-tool",
            resultJson = """{"exit_code":0,"stdout":"first\nsecond \ud83d\udd27","stderr":"warning\n","truncated":true}""",
            isError = false,
        )
        assertEquals("first\nsecond 🔧", update.stdout)
        assertEquals("warning\n", update.stderr)
        assertTrue(update.truncated)
        assertEquals(ShellToolStatus.Completed, update.status)
    }

    @Test
    fun timeoutWinsOverGenericFailure() {
        val update = shellFinished(
            id = "task-2",
            resultJson = """{"data":{"timed_out":true,"stderr":"late"}}""",
            isError = true,
        )

        assertEquals(ShellToolStatus.TimedOut, update.status)
        assertTrue(update.stderr.contains("late"))
    }

    @Test
    fun maskedPermissionDenialReportedByToolMapsToFailed() {
        val update = shellFinished(
            id = "task-denied",
            resultJson = """
                {"data":{"stdout":"Access denied","stderr":"","exit_code":0,"is_error":true}}
            """.trimIndent(),
            isError = false,
        )

        assertEquals(ShellToolStatus.Failed, update.status)
        assertEquals(0, update.exitCode)
    }
}
