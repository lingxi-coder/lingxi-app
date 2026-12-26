package com.lingxi.code.computeruse

import java.io.IOException
import java.nio.file.Files
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ComputerUseAuditStoreTest {
    private val retention = 30L * 24 * 60 * 60 * 1_000
    private suspend fun ComputerUseAuditStore.record(name: String) = append("device", name, ComputerUseRisk.Normal, "allowed", "ok")

    @Test fun expiryBoundaryRestartFailureAndClear() = runBlocking {
        val directory = Files.createTempDirectory("audit").toFile()
        try {
            var now = 1L
            val file = directory.resolve("events.jsonl")
            fun names() = file.readLines().map { JSONObject(it).getString("action_type") }
            val first = ComputerUseAuditStore(directory, { now })
            first.record("old")
            now += retention
            var moves = 0
            val next = ComputerUseAuditStore(directory, { now }) { from, to ->
                if (++moves == 1) throw IOException("simulated replace failure")
                check(from.renameTo(to))
            }
            next.record("boundary")
            assertEquals(0, moves)
            now++
            next.record("retry")
            assertEquals(listOf("old", "boundary", "retry"), names())
            now += 60_000
            next.record("new")
            assertEquals(2, moves)
            assertEquals(listOf("boundary", "retry", "new"), names())
            val clear = launch { next.clear() }
            clear.join()
            assertFalse(file.exists())
            next.record("after")
            assertEquals(listOf("after"), names())
        } finally { directory.deleteRecursively() }
    }
}
