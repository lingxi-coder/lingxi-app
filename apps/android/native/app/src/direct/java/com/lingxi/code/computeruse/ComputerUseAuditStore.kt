package com.lingxi.code.computeruse

import android.content.Context
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal class ComputerUseAuditStore(
    private val directory: File,
    private val now: () -> Long = System::currentTimeMillis,
    private val replace: (File, File) -> Unit = { source, target ->
        Files.move(source.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    },
) {
    constructor(context: Context) : this(File(context.filesDir, "computer-use/audit"))

    private val file = File(directory, "events.jsonl")
    private val temp = File(directory, "events.jsonl.tmp")
    private val lock = Mutex()
    private var nextPrune = Long.MIN_VALUE
    private val retention = 30L * 24 * 60 * 60 * 1_000

    // Once an operation has happened its audit record must survive cancellation.
    // Acquire in caller order, then move the entire critical section off main.
    private suspend fun serialized(action: () -> Unit) = withContext(NonCancellable) {
        lock.withLock { withContext(Dispatchers.IO) { action() } }
    }

    suspend fun append(
        targetPackage: String,
        actionType: String,
        risk: ComputerUseRisk,
        confirmation: String,
        result: String,
    ) = serialized {
        val timestamp = now()
        val record = JSONObject()
            .put("timestamp_ms", timestamp)
            .put("target_package", targetPackage)
            .put("action_type", actionType)
            .put("risk", risk.name.lowercase())
            .put("confirmation", confirmation)
            .put("result", result)
        directory.mkdirs()
        file.appendText(record.toString() + "\n")
        if (timestamp >= nextPrune) {
            try {
                pruneLocked(timestamp)
            } catch (_: IOException) {
                // Append succeeded. Keep the original intact and retry on a later action.
                nextPrune = timestamp + 60_000
            }
        }
        nextPrune = minOf(nextPrune, timestamp + retention + 1)
    }

    suspend fun clear() = serialized {
        temp.delete()
        if (file.delete() || !file.exists()) nextPrune = Long.MAX_VALUE
    }

    private fun pruneLocked(timestamp: Long) {
        val cutoff = timestamp - retention
        var next = Long.MAX_VALUE
        // Recover the earliest expiry on the first append without rewriting a
        // fresh log. Only an expired or malformed line requires compaction.
        fun expiry(line: String): Long? {
            val at = runCatching { JSONObject(line).getLong("timestamp_ms") }.getOrNull() ?: return null
            if (at < cutoff) return null
            return at + retention + 1
        }
        temp.delete()
        val compact = file.useLines { lines ->
            lines.any { line ->
                val due = expiry(line)
                if (due != null) next = minOf(next, due)
                due == null
            }
        }
        if (compact) {
            try {
                temp.bufferedWriter().use { output ->
                    file.forEachLine { line ->
                        expiry(line)?.let { due ->
                            next = minOf(next, due)
                            output.appendLine(line)
                        }
                    }
                }
                replace(temp, file)
            } finally {
                temp.delete()
            }
        }
        nextPrune = next
    }
}
