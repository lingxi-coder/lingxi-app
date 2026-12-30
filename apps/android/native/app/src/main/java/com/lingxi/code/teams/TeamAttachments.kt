package com.lingxi.code.teams

import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.Base64

/**
 * A file as a Team message carries it (Desktop `packages/teams/attachments.ts`). [revoked]: its sender took it back and its bytes
 * are inaccessible. The bytes are read through the service every time, so they are only ever shown to someone who reads that conversation now.
 */
internal data class TeamMessageAttachment(val attachmentId: String, val name: String, val mime: String, val byteLength: Int, val sha256: String, val revoked: Boolean = false) {
    val isMedia get() = mime == "audio/wav" || mime == "video/mp4"
    val isImage get() = mime == "image/png" || mime == "image/jpeg"
    companion object {
        /** The files of one stored message, read strictly: a list that breaks the contract fails the message, as any other bad field does. */
        fun list(value: JSONArray?): List<TeamMessageAttachment> {
            if (value == null) return emptyList()
            if (value.length() !in 1..TeamAttachments.MESSAGE_FILES) throw TeamMessageFailure("INVALID_DATA")
            return (0 until value.length()).map { index ->
                val v = value.optJSONObject(index) ?: throw TeamMessageFailure("INVALID_DATA")
                val id = v.opt("attachmentId") as? String; val name = v.opt("name") as? String; val mime = v.opt("mime") as? String
                val length = (v.opt("byteLength") as? Number)?.toLong(); val digest = v.opt("sha256") as? String
                val revoked = if (v.has("revoked")) v.opt("revoked") as? Boolean ?: throw TeamMessageFailure("INVALID_DATA") else false
                if (id == null || !ID.matches(id) || name.isNullOrEmpty() || name.length > 120 || mime !in TeamAttachments.TYPES ||
                    length == null || length !in 1..TeamAttachments.FILE_BYTES || digest == null || !DIGEST.matches(digest)) throw TeamMessageFailure("INVALID_DATA")
                TeamMessageAttachment(id, name, mime!!, length.toInt(), digest, revoked)
            }.also { files -> if (files.map { it.attachmentId }.distinct().size != files.size) throw TeamMessageFailure("INVALID_DATA") }
        }
        private val ID = Regex("^[A-Za-z0-9_-]{8,64}$")
        private val DIGEST = Regex("^[a-f0-9]{64}$")
    }
}

/** On a Bot's reply: a file of the conversation its model was given, as the service checked it. */
internal data class TeamReadFile(val attachmentId: String, val name: String) {
    companion object {
        /** Never throws: what a Bot read is a note under its reply, and a note that cannot be read is left out. */
        fun list(value: JSONArray?): List<TeamReadFile> = (0 until (value?.length() ?: 0)).mapNotNull { index ->
            val v = value!!.optJSONObject(index) ?: return@mapNotNull null
            val id = v.opt("attachmentId") as? String; val name = v.opt("name") as? String
            if (id.isNullOrEmpty() || name.isNullOrEmpty()) null else TeamReadFile(id, name)
        }
    }
}

/** A file in an unsent message. [sent] is how many of its bytes the service has; [error] is the service's code, or a local one, when it failed. */
internal data class TeamDraftFile(val uploadId: String, val name: String, val mime: String, val byteLength: Int, val state: State = State.Uploading, val sent: Int = 0, val error: String? = null, val voicePreview: ByteArray? = null, val retryable: Boolean = false, val channelGeneration: Long? = null,
    val source: TeamRetryFiles.Source? = null, val voiceMessage: Boolean = false) {
    enum class State { Uploading, Ready, Failed }
}

/** A file the viewer chose, read into memory. [error]: it could not be read or made into a kind Teams takes. */
internal class TeamChosenFile(val name: String, val type: String, val bytes: ByteArray, val error: String? = null, val sourceSize: Long? = null, val voiceMessage: Boolean = false)

/** A chosen file that did not go into the message, and why. */
internal data class TeamFileRefusal(val name: String, val code: String, val byteLength: Long? = null)

/**
 * Failed transfers and verified channel uploads awaiting send share this budget. Sources are private to their original draft and upload,
 * never exposed through the file provider and never recovered across process launches.
 * All file operations run on the IO dispatcher.
 */
internal class TeamRetryFiles(private val directory: java.io.File, private val byteLimit: Long = 4L * TeamAttachments.MESSAGE_BYTES) {
    private var prepared = false

    class Source internal constructor(private val file: java.io.File, private val draft: String, private val id: String) {
        fun read(key: String, uploadId: String, expected: Int): ByteArray {
            if (key != draft || id != uploadId || expected !in 1..TeamAttachments.FILE_BYTES || file.length() != expected.toLong()) {
                throw TeamMessageFailure("UPLOAD_EXPIRED")
            }
            return file.readBytes().also { if (it.size != expected) throw TeamMessageFailure("UPLOAD_EXPIRED") }
        }
        fun delete() { file.delete() }
    }

    @Synchronized fun prepare() {
        if (prepared) return
        // This folder contains only scratch copies from a previous process.
        directory.listFiles()?.forEach { if (it.isFile && it.extension == "retry") it.delete() }
        prepared = true
    }

    @Synchronized fun save(draft: String, id: String, bytes: ByteArray): Source {
        prepare()
        require(bytes.size in 1..TeamAttachments.FILE_BYTES)
        check(directory.isDirectory || directory.mkdirs())
        val used = checkNotNull(directory.listFiles()).sumOf { it.length() }
        if (bytes.size > byteLimit - used) throw TeamMessageFailure("UPLOAD_QUOTA_EXCEEDED")
        val file = java.io.File.createTempFile("upload-", ".retry", directory)
        try {
            file.writeBytes(bytes)
            return Source(file, draft, id)
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    companion object {
        private var instance: TeamRetryFiles? = null
        @Synchronized fun shared(cacheDirectory: java.io.File): TeamRetryFiles = instance
            ?: TeamRetryFiles(java.io.File(cacheDirectory, "team-upload-retry")).also { instance = it }
    }
}

/** The rules for files in a Team message. No Android types, so they are tested on the JVM; iOS has the same in `TeamAttachments.swift`. */
internal object TeamAttachments {
    const val PART_BYTES = 700 * 1024
    const val FILE_BYTES = 10 * 1024 * 1024
    const val MAX_PARTS = (FILE_BYTES + PART_BYTES - 1) / PART_BYTES
    const val ENCODED_PART_BYTES = 4 * ((PART_BYTES + 2) / 3)
    const val UPLOAD_BATCH_PARTS = 3
    const val DOWNLOAD_BATCH_PARTS = 5
    const val MESSAGE_FILES = 5
    const val MESSAGE_BYTES = 20 * 1024 * 1024
    val TYPES = listOf("image/png", "image/jpeg", "application/pdf", "text/plain", "audio/wav", "video/mp4")
    fun supportsMedia(kind: String): Boolean = kind == "channel" || kind == "dm" || kind == "bot_dm"
    /** What the system's file chooser is asked for. A picture of another kind is made into a JPEG; anything else that gets through is refused with the reason. */
    val CHOOSER_TYPES = arrayOf("image/*", "application/pdf", "text/plain", "text/markdown", "text/csv", "text/comma-separated-values")
    private val TEXT_ENDINGS = setOf("txt", "md", "markdown", "csv", "log")

    /** The type a file is sent as, from what the system says about it and from its name; null for a kind of file Teams does not take. */
    fun type(name: String, declared: String): String? {
        when (val given = declared.lowercase().substringBefore(';').trim()) {
            "image/png", "image/jpeg", "application/pdf", "audio/wav", "video/mp4" -> return given
            "audio/x-wav", "audio/wave", "audio/vnd.wave" -> return "audio/wav"
            "image/jpg" -> return "image/jpeg"
            "text/plain", "text/markdown", "text/csv" -> return "text/plain"
            "", "application/octet-stream" -> Unit
            else -> return null
        }
        val ending = if ('.' in name) name.substringAfterLast('.').lowercase() else ""
        return when (ending) {
            "mp4" -> "video/mp4"
            "wav" -> "audio/wav"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "pdf" -> "application/pdf"
            else -> if (ending in TEXT_ENDINGS) "text/plain" else null
        }
    }

    /** A file's own name as the service takes it: no path, no control characters, at most 120 UTF-16 units with its ending kept. */
    fun name(name: String): String {
        val base = name.split('/', '\\').last().filterNot { it.code <= 0x1f || it.code == 0x7f }.trim()
        if (base.isEmpty() || base == "." || base == "..") return "file"
        if (base.length <= 120) return base
        val dot = base.lastIndexOf('.')
        val ending = if (dot > 0 && base.length - dot <= 10) base.substring(dot) else ""
        val body = base.substring(0, base.length - ending.length)
        val stem = StringBuilder()
        var index = 0
        // A character is never cut in half.
        while (index < body.length) {
            val units = Character.charCount(body.codePointAt(index))
            if (stem.length + units > 120 - ending.length) break
            stem.append(body, index, index + units); index += units
        }
        return stem.toString().trimEnd() + ending
    }

    /** 1.4 MB, 320 KB, 12 B. */
    fun size(bytes: Int): String = size(bytes.toLong())

    fun size(bytes: Long): String = when {
        bytes >= 1024 * 1024 -> { val tenths = Math.round(bytes / (1024.0 * 1024.0) * 10); if (tenths % 10 == 0L) "${tenths / 10} MB" else "${tenths / 10}.${tenths % 10} MB" }
        bytes >= 1024 -> "${Math.round(bytes / 1024.0)} KB"
        else -> "$bytes B"
    }

    class Picked(val name: String, val type: String, val size: Int)
    data class Accepted(val index: Int, val name: String, val mime: String)
    data class Admission(val accepted: List<Accepted>, val refused: List<TeamFileRefusal>)

    /**
     * Which of the chosen files go into a draft that already holds files of [draft] bytes each, in the order they were chosen, and why
     * each of the others does not: not a kind Teams takes, empty, over 10 MiB, a sixth file, or more than 20 MiB together.
     */
    fun admit(draft: List<Int>, files: List<Picked>): Admission {
        val accepted = mutableListOf<Accepted>(); val refused = mutableListOf<TeamFileRefusal>()
        var count = draft.size; var total = draft.sumOf { it.toLong() }
        files.forEachIndexed { index, file ->
            val mime = type(file.name, file.type); val sendName = name(file.name)
            val code = when {
                mime == null -> "ATTACHMENT_TYPE"
                file.size == 0 -> "ATTACHMENT_EMPTY"
                file.size > FILE_BYTES -> "ATTACHMENT_TOO_LARGE"
                count >= MESSAGE_FILES -> "ATTACHMENT_COUNT"
                total + file.size > MESSAGE_BYTES -> "ATTACHMENT_TOTAL"
                else -> null
            }
            if (code != null) {
                val size = when (code) {
                    "ATTACHMENT_TOO_LARGE" -> file.size.toLong()
                    "ATTACHMENT_TOTAL" -> total + file.size
                    else -> null
                }
                refused += TeamFileRefusal(sendName, code, size)
            }
            else { accepted += Accepted(index, sendName, mime!!); count += 1; total += file.size }
        }
        return Admission(accepted, refused)
    }

    class Preparation(draft: List<Int>) {
        private val sizes = draft.toMutableList()
        private val prepared = mutableListOf<TeamChosenFile>()
        val files: List<TeamChosenFile> get() = prepared
        val full: Boolean get() = sizes.size >= MESSAGE_FILES

        fun add(file: TeamChosenFile) {
            if (file.error != null) {
                prepared += file
                return
            }
            val admission = admit(sizes, listOf(Picked(file.name, file.type, file.bytes.size)))
            val refusal = admission.refused.firstOrNull()
            if (refusal != null) {
                prepared += TeamChosenFile(file.name, file.type, ByteArray(0), refusal.code, refusal.byteLength)
            } else if (admission.accepted.first().mime == "audio/wav" && !isVoiceWav(file.bytes)) {
                prepared += TeamChosenFile(file.name, file.type, ByteArray(0), "ATTACHMENT_VOICE_FORMAT")
            } else {
                sizes += file.bytes.size
                prepared += file
            }
        }
    }

    /** The PCM format shared by the recorder and the upload validator. */
    fun isVoiceWav(bytes: ByteArray): Boolean {
        if (bytes.size < 46) return false
        val view = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        fun u16(at: Int) = view.getShort(at).toInt() and 0xffff
        fun u32(at: Int) = view.getInt(at).toLong() and 0xffffffffL
        if (view.getInt(0) != 0x46464952 || view.getInt(8) != 0x45564157 || u32(4) != (bytes.size - 8).toLong()) return false
        var at = 12
        var format = false
        var samples = false
        while (at < bytes.size) {
            if (at + 8 > bytes.size) return false
            val size = u32(at + 4)
            val start = at + 8
            val end = start + size + size % 2
            if (end > bytes.size) return false
            when (view.getInt(at)) {
                0x20746d66 -> { // fmt
                    if (format || size < 16 || u16(start) != 1 || u16(start + 2) != 1 || u32(start + 4) != 16_000L ||
                        u32(start + 8) != 32_000L || u16(start + 12) != 2 || u16(start + 14) != 16) return false
                    format = true
                }
                0x61746164 -> { // data
                    if (samples || !format || size == 0L || size % 2 != 0L || size > 60 * 32_000L) return false
                    samples = true
                }
            }
            at = end.toInt()
        }
        return format && samples
    }

    fun sha256Hex(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    /** Whether an answer will not change by asking again. Anything else (no connection, a busy service) is tried again. */
    fun isFinal(code: String): Boolean = permanentSafetyFailure(code) || code == "STALE_CHANNEL_MEMBERSHIP" || code.startsWith("UPLOAD_") || code.startsWith("ATTACHMENT_") || code.startsWith("INVALID_") ||
        code in setOf("CONVERSATION_REQUIRED", "MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "SIGN_IN_REQUIRED", "REQUEST_TOO_LARGE", "COMMAND_ID_CONFLICT")

    fun boundedInt(value: Any?, range: IntRange): Int? {
        val number = value as? Number ?: return null
        val integer = number.toInt()
        return integer.takeIf { it in range && number.toDouble() == it.toDouble() }
    }

    /** Assembles each page into the same exact-sized buffer and checks the whole file against the message. */
    class Download(private val file: TeamMessageAttachment) {
        private val bytes = ByteArray(file.byteLength.takeIf { it in 1..FILE_BYTES } ?: damaged())
        private var totalParts: Int? = null
        private var written = 0
        var nextIndex = 0
            private set
        val complete get() = nextIndex == totalParts

        fun append(page: JSONObject) {
            val parts = boundedInt(page.opt("parts"), 1..MAX_PARTS) ?: damaged()
            val index = boundedInt(page.opt("index"), 0 until parts) ?: damaged()
            val data = page.optJSONArray("data") ?: damaged()
            if (page.opt("attachmentId") != file.attachmentId || index != nextIndex ||
                (totalParts != null && parts != totalParts) ||
                data.length() !in 1..minOf(DOWNLOAD_BATCH_PARTS, parts - index)
            ) damaged()

            val decoder = Base64.getDecoder()
            for (partIndex in 0 until data.length()) {
                val encoded = data.opt(partIndex) as? String ?: damaged()
                if (encoded.length !in 4..ENCODED_PART_BYTES) damaged()
                val part = try { decoder.decode(encoded) } catch (_: IllegalArgumentException) { damaged() }
                if (part.size !in 1..minOf(PART_BYTES, bytes.size - written)) damaged()
                part.copyInto(bytes, written)
                written += part.size
            }
            totalParts = parts
            nextIndex += data.length()
        }

        fun finish(): ByteArray {
            if (!complete || written != bytes.size || sha256Hex(bytes) != file.sha256) damaged()
            return bytes
        }

        private fun damaged(): Nothing = throw TeamMessageFailure("ATTACHMENT_DAMAGED")
    }

    /** What a picture's bytes are: `image/png` or `image/jpeg` by their first bytes, null for anything else (which is made into a JPEG before it is sent). */
    fun pictureType(bytes: ByteArray): String? {
        fun at(index: Int) = bytes[index].toInt() and 0xff
        if (bytes.size >= 8 && listOf(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a).withIndex().all { (index, value) -> at(index) == value }) return "image/png"
        if (bytes.size >= 3 && at(0) == 0xff && at(1) == 0xd8 && at(2) == 0xff) return "image/jpeg"
        return null
    }

    /** Whether the unsent message can be sent: every file is checked, and there is text or a file. */
    fun canSend(text: String, files: List<TeamDraftFile>, measuredBytes: Int? = null): Boolean {
        if (files.any { it.state != TeamDraftFile.State.Ready }) return false
        if (files.isEmpty() && text.isBlank()) return false
        return (measuredBytes ?: TeamsComposeLogic.byteLength(text)) <= TeamsComposeLogic.MESSAGE_BYTES
    }

    /** What a pending bubble or a snippet says for a message of files alone. */
    fun said(text: String, names: List<String>): String = text.ifEmpty { names.joinToString(", ") }

    /** The names an unsent message's command keeps for its pending bubble; they are not sent. */
    fun names(intent: JSONObject): List<String> = intent.optJSONArray("attachmentNames")?.strings() ?: emptyList()
}
