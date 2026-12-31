package com.lingxi.code.project

import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardOpenOption
import java.util.UUID

/**
 * The project index commits an install. The project manifest commits a removal.
 * A process can die between either commit and an atomic directory rename. Keep
 * this small receipt outside the UUID namespace until cleanup succeeds.
 *
 * All calls are serialized by ProjectStore.admissionRepositoryMutex, including
 * reloads from the scheduled owner and conversation admission paths.
 */
internal class BotMarketTransaction private constructor(
    private val folder: File,
    val projectId: String,
    private val operation: String,
    private val manifestDigest: String,
) {
    private val project = File(folder.parentFile, projectId)
    private val receipt = File(folder, RECEIPT)
    private val proof = listOf(operation, projectId, folder.name, manifestDigest).joinToString("\n")
    private val target = if (operation == INSTALL) project else File(project, MARKET_PACKAGE_DIR)
    private fun marker(directory: File) = File(directory, folder.name)
    val staged = File(folder, "staged")

    private fun begin() {
        Files.createDirectory(folder.toPath())
        try {
            writeProof(receipt)
            if (operation == INSTALL) Files.createDirectory(staged.toPath())
            else check(project.directory() && target.directory())
            writeProof(marker(if (operation == INSTALL) staged else target))
        } catch (error: Exception) {
            // Nothing was published. Never traverse an unexpected existing entry.
            staged.delete()
            receipt.delete()
            folder.delete()
            throw error
        }
    }

    private fun writeProof(file: File) {
        Files.write(file.toPath(), proof.toByteArray(), StandardOpenOption.WRITE,
            StandardOpenOption.CREATE_NEW, StandardOpenOption.SYNC, NOFOLLOW_LINKS)
    }

    fun publishInstall() {
        check(operation == INSTALL && folder.directory() && staged.directory() &&
            marker(staged).smallText() == proof && Files.notExists(project.toPath(), NOFOLLOW_LINKS))
        Files.move(staged.toPath(), project.toPath(), ATOMIC_MOVE)
    }

    /** A transient cleanup failure never changes the commit outcome. The next
     * load retries only trees with both the receipt and matching private marker. */
    fun finish(indexed: Boolean, emptySessions: String? = null): Boolean {
        return try {
            if (!folder.directory() || receipt.smallText() != proof) return false
            if (Files.notExists(staged.toPath(), NOFOLLOW_LINKS)) {
                if (!settlePublished(indexed, emptySessions)) return false
            }
            // The marker is deleted last so an interrupted cleanup can resume.
            if (!Files.notExists(staged.toPath(), NOFOLLOW_LINKS)) {
                if (owns(staged)) {
                    deleteMarketTree(staged, marker(staged))
                } else {
                    // The process may have stopped between removing the final
                    // marker and removing the now-empty staging directory.
                    // Never walk an unmarked tree or touch a live target.
                    if (!staged.directory() || !Files.notExists(target.toPath(), NOFOLLOW_LINKS) ||
                        staged.list()?.isEmpty() != true) return false
                    Files.delete(staged.toPath())
                }
            }
            Files.deleteIfExists(receipt.toPath())
            Files.deleteIfExists(folder.toPath())
            true
        } catch (_: java.io.IOException) {
            false
        } catch (_: SecurityException) {
            false
        }
    }

    private fun owns(directory: File) = directory.directory() && marker(directory).smallText() == proof

    private fun settlePublished(indexed: Boolean, emptySessions: String?): Boolean {
        if (Files.notExists(project.toPath(), NOFOLLOW_LINKS)) return true
        if (!project.directory()) return false
        if (Files.notExists(target.toPath(), NOFOLLOW_LINKS)) return true
        if (!owns(target)) return false
        val quarantine = when {
            operation == INSTALL && !indexed -> {
                // The rename won, but the index commit did not. A changed
                // manifest, workspace or session index must never be discarded.
                if (emptySessions == null || !unusedInstall(emptySessions)) return false
                true
            }
            operation == REMOVE && indexed -> {
                val bytes = manifestBytes() ?: return false
                // A session refresh may have updated the manifest after commit
                // but before cleanup. Only retire an unbound project's package.
                val record = try { JSONObject(bytes.decodeToString()) } catch (_: org.json.JSONException) { return false }
                if (record.optString("id") != projectId) return false
                record.isNull("personalBot")
            }
            else -> false
        }
        if (quarantine) Files.move(target.toPath(), staged.toPath(), ATOMIC_MOVE)
        else Files.delete(marker(target).toPath())
        return true
    }

    private fun manifestBytes(): ByteArray? {
        val file = File(project, PROJECT_MANIFEST_FILE)
        if (!Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS) || file.length() > 2_097_152) return null
        return Files.newInputStream(file.toPath(), NOFOLLOW_LINKS).use { it.readBytes() }
    }

    private fun unusedInstall(emptySessions: String): Boolean {
        val workspace = File(project, PROJECT_WORKSPACE_DIR)
        val expected = setOf(PROJECT_WORKSPACE_DIR, PROJECT_MANIFEST_FILE, PROJECT_SESSION_INDEX_FILE,
            PROJECT_SYNC_BASELINE_FILE, MARKET_PACKAGE_DIR, folder.name)
        return project.list()?.toSet() == expected && workspace.directory() && workspace.list()?.isEmpty() == true &&
            File(project, PROJECT_SESSION_INDEX_FILE).smallText() == emptySessions &&
            marketFileDigest(manifestBytes() ?: return false) == manifestDigest
    }

    data class Recovery(val rescan: Boolean, val pendingRemovals: Set<String>)

    companion object {
        private const val PREFIX = ".market-transaction-"
        private const val RECEIPT = "receipt"
        private const val INSTALL = "install"
        private const val REMOVE = "remove"

        private fun File.directory() = Files.isDirectory(toPath(), NOFOLLOW_LINKS)

        private fun File.smallText(): String? {
            if (!Files.isRegularFile(toPath(), NOFOLLOW_LINKS)) return null
            return Files.newInputStream(toPath(), NOFOLLOW_LINKS).bufferedReader().use {
                val buffer = CharArray(512)
                val n = it.read(buffer)
                if (n in 1 until buffer.size && it.read() == -1) String(buffer, 0, n) else null
            }
        }

        fun start(root: File, projectId: String, manifest: String, removing: Boolean): BotMarketTransaction {
            check(isLowercaseUuid(projectId) && root.directory())
            val folder = File(root, PREFIX + UUID.randomUUID())
            return BotMarketTransaction(folder, projectId, if (removing) REMOVE else INSTALL,
                marketFileDigest(manifest.toByteArray())).also { it.begin() }
        }

        fun recover(entries: Array<out File>, indexed: List<String>, emptySessions: String): Recovery {
            var changed = false
            val pending = mutableSetOf<String>()
            for (folder in entries) {
                if (!folder.name.startsWith(PREFIX) || !isLowercaseUuid(folder.name.removePrefix(PREFIX)) ||
                    !folder.directory() || !folder.parentFile!!.directory()) continue
                val parts = try {
                    File(folder, RECEIPT).smallText()?.split('\n') ?: continue
                } catch (_: java.io.IOException) { continue }
                if (parts.size != 4 || parts[0] !in setOf(INSTALL, REMOVE) || !isLowercaseUuid(parts[1]) ||
                    parts[2] != folder.name || !botMarketDigest.matches(parts[3])) continue
                val operation = BotMarketTransaction(folder, parts[1], parts[0], parts[3])
                val finished = operation.finish(parts[1] in indexed, emptySessions)
                if (!finished && parts[0] == REMOVE) pending += parts[1]
                if (parts[0] == INSTALL) changed = true
            }
            return Recovery(changed, pending)
        }
    }
}
