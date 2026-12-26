package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.FfiConverterTypeClientEvent
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer

/**
 * Temporary FIFO for bursts while a snapshot is in flight. The file is unlinked
 * before writing any content and is closed on drain or source cancellation.
 * Use UniFFI's own codec to preserve isolated UTF-16 units and all control events.
 */
internal class ClientEventOverflow(
    private val directory: File,
    private val ownership: QueuedConversationTurns? = null,
    private val limit: Long = 32L * 1024 * 1024,
) : EventOverflow<ClientEvent> {
    private var file: RandomAccessFile? = null
    private var start = 0L
    private var end = 0L
    override val pending get() = end > start
    override fun size(event: ClientEvent): Long =
        FfiConverterTypeClientEvent.allocationSize(event).coerceAtMost(Int.MAX_VALUE.toULong()).toLong()

    private fun open(): RandomAccessFile {
        val path = File.createTempFile("conversation-", ".pending", directory)
        try {
            val handle = RandomAccessFile(path, "rw")
            if (!path.delete()) {
                handle.close()
                throw IOException("Cannot unlink temporary conversation file")
            }
            file = handle
            return handle
        } finally {
            if (path.exists()) path.delete()
        }
    }

    override fun append(event: ClientEvent, bytes: Long): Boolean {
        // Frame length, three ownership flags in one byte and an optional turn id.
        val header = Int.SIZE_BYTES + 1 + Long.SIZE_BYTES
        if (bytes > 4L * 1024 * 1024 || end + bytes + header > limit) return false
        return try {
            val handle = file ?: open()
            val data = ByteBuffer.allocate(bytes.toInt() + header)
            val owner = ownership?.rawOwnerFor(event)
            var flags = if (owner != null) 1 else 0
            if (ownership?.isAttachSnapshot(event) == true) flags = flags or 2
            if (ownership?.isRejection(event) == true) flags = flags or 4
            data.putInt(0).put(flags.toByte()).putLong(owner ?: 0L)
            FfiConverterTypeClientEvent.write(event, data)
            data.putInt(0, data.position() - 4)
            handle.seek(end)
            handle.write(data.array(), 0, data.position())
            end += data.position()
            true
        } catch (_: IOException) {
            // The committed offset excludes partial writes. Fall back to suspending
            // the producer until space is available, never drop an event.
            false
        }
    }

    override fun remove(): ClientEvent {
        val handle = checkNotNull(file)
        handle.seek(start)
        val size = handle.readInt()
        check(size >= 9 && start + size + 4 <= end)
        val data = ByteBuffer.allocate(size)
        handle.readFully(data.array())
        val flags = data.get().toInt()
        val owner = data.long
        val event = FfiConverterTypeClientEvent.read(data)
        ownership?.restoreIngress(event, owner.takeIf { flags and 1 != 0 }, flags and 2 != 0, flags and 4 != 0)
        start += 4L + size
        if (!pending) close()
        return event
    }

    override fun close() {
        file?.close()
        file = null
        start = 0L
        end = 0L
    }
}
