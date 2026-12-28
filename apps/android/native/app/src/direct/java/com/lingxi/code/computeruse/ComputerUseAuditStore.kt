package com.lingxi.code.computeruse

import android.content.Context
import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** Only fixed status codes reach the audit log, including on cancellation. */
internal class ComputerUseActionReceipt {
    var confirmation = "not-required"
    var result = "not-dispatched"
    private var partialDetail: String? = null

    fun partialScroll(accepted: Int, planned: Int) {
        partialDetail = "Android 已接受 $accepted/$planned 次滚动，后续滚动已停止。请先重新读取界面，不要重复已接受的操作"
    }

    fun complete(success: Boolean): String {
        result = when {
            success -> "success"
            partialDetail != null -> "partial"
            else -> "failed"
        }
        return partialDetail ?: if (success) "操作已执行" else "Android 拒绝了该操作"
    }

    fun dispatched() {
        result = "dispatched-unconfirmed"
    }

    fun protectedTarget(stop: () -> Unit) {
        result = "protected-target"
        // Revocation happens before the finally block performs any file I/O.
        stop()
    }
}

/**
 * Preserve the action result or exception even when its audit write fails.
 * Keep read-only observations available until the user starts a new session.
 */
internal class ComputerUseAuditGate(private val reportFailure: (Long, String) -> Unit) {
    @Volatile private var pausedThrough = Long.MIN_VALUE
    private val failure = "审计记录写入失败，后续操作已暂停。请先查看当前界面，确认操作结果后再重新启动控制会话"

    fun warning(epoch: Long): String? = if (epoch <= pausedThrough) failure else null

    fun requireWritable(epoch: Long) {
        warning(epoch)?.let { throw AndroidComputerUseFfiException.PermissionDenied(it) }
    }

    suspend fun write(epoch: Long, append: suspend () -> Unit) {
        try {
            append()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // Late completions from voice or a stopped session cannot reset a newer fault.
            synchronized(this) { pausedThrough = maxOf(pausedThrough, epoch) }
            reportFailure(epoch, failure)
        }
    }

    suspend fun <T> track(
        epoch: Long,
        record: suspend (ComputerUseActionReceipt) -> Unit,
        execute: suspend (ComputerUseActionReceipt) -> T,
    ): T {
        requireWritable(epoch)
        val receipt = ComputerUseActionReceipt()
        return try {
            execute(receipt)
        } finally {
            write(epoch) { record(receipt) }
        }
    }
}

internal class ComputerUseAuditStore(
    private val directory: File,
    private val now: () -> Long = System::currentTimeMillis,
    private val replace: (File, File) -> Unit = { source, target ->
        Files.move(source.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    },
) {
    constructor(context: Context) : this(File(context.filesDir, "computer-use/audit"))

    private val legacy = File(directory, "events.jsonl")
    private val temp = File(directory, "events.jsonl.tmp")
    private val segment = Regex("""events-(-?\d+)\.jsonl""")
    private val lock = Mutex()
    private var nextPrune = Long.MIN_VALUE
    private var nextLegacyPrune = Long.MIN_VALUE
    private val dayMs = 24L * 60 * 60 * 1_000
    private val retention = 30 * dayMs

    // Once an operation has happened its audit record must survive cancellation.
    // Acquire in caller order, then move the entire critical section off main.
    private suspend fun <T> serialized(action: () -> T): T = withContext(NonCancellable) {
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
        if (!directory.isDirectory && !directory.mkdirs()) throw IOException("Audit directory unavailable")
        val file = File(directory, "events-${Math.floorDiv(timestamp, dayMs)}.jsonl")
        file.appendText(record.toString() + "\n")
        if (timestamp >= nextPrune) {
            try {
                pruneLocked(timestamp)
            } catch (_: IOException) {
                // Append succeeded. Keep the original intact and retry on a later action.
                nextPrune = timestamp + 60_000
            } catch (_: SecurityException) {
                nextPrune = timestamp + 60_000
            }
        }
        nextPrune = minOf(nextPrune, timestamp + retention + 1)
    }

    suspend fun clear(): Boolean = serialized {
        nextPrune = Long.MIN_VALUE
        nextLegacyPrune = Long.MIN_VALUE
        try {
            var cleared = true
            for (file in files()) {
                // Try all entries even when a particular deletion failed.
                if (!file.delete() && !Files.notExists(file.toPath())) cleared = false
            }
            cleared && files().isEmpty()
        } catch (_: IOException) {
            false
        } catch (_: SecurityException) {
            false
        }
    }

    private fun files(): List<File> {
        if (Files.notExists(directory.toPath())) return emptyList()
        val entries = directory.listFiles() ?: throw IOException("Cannot list audit files")
        return entries.filter { it == temp || it == legacy || segment.matches(it.name) }
    }

    private fun pruneLocked(timestamp: Long) {
        val cutoff = timestamp - retention
        val boundary = Math.floorDiv(cutoff, dayMs)
        var next = Long.MAX_VALUE
        Files.deleteIfExists(temp.toPath())
        for (file in files()) {
            // A legacy file can span multiple days. Let it age out in place so
            // an interrupted upgrade never duplicates or loses existing events.
            val day = segment.matchEntire(file.name)?.groupValues?.get(1)?.toLongOrNull()
            when {
                day == null -> {
                    if (timestamp >= nextLegacyPrune) nextLegacyPrune = pruneBoundary(file, cutoff)
                    next = minOf(next, nextLegacyPrune)
                }
                day == boundary -> next = minOf(next, pruneBoundary(file, cutoff))
                day < boundary -> Files.deleteIfExists(file.toPath())
                // No reads for intact days. Once their first millisecond is due,
                // the boundary scan schedules the exact next expiry.
                else -> next = minOf(next, day * dayMs + retention + 1)
            }
        }
        nextPrune = next
    }

    private fun pruneBoundary(file: File, cutoff: Long): Long {
        var next = Long.MAX_VALUE
        fun expiry(line: String): Long? {
            val at = runCatching { JSONObject(line).getLong("timestamp_ms") }.getOrNull() ?: return null
            if (at < cutoff) return null
            return at + retention + 1
        }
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
        return next
    }
}
