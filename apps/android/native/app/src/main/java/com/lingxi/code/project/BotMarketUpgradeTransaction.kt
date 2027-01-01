package com.lingxi.code.project

import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes
import java.util.UUID

internal const val MARKET_INSTALLATION_FILE = ".installation.json"

private fun File.absent() = Files.notExists(toPath(), NOFOLLOW_LINKS)
private fun File.directory() = Files.isDirectory(toPath(), NOFOLLOW_LINKS)
private fun File.bytes(limit: Int = 1024 * 1024): ByteArray {
    val attrs = Files.readAttributes(toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS)
    check(attrs.isRegularFile && attrs.size() in 1..limit.toLong())
    val bytes = ByteArray(attrs.size().toInt())
    Files.newInputStream(toPath(), NOFOLLOW_LINKS).use { stream ->
        var at = 0
        while (at < bytes.size) {
            val read = stream.read(bytes, at, bytes.size - at)
            check(read > 0)
            at += read
        }
        check(stream.read() == -1)
    }
    return bytes
}

private fun File.createProof(value: String) {
    Files.write(toPath(), value.toByteArray(), StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE,
        StandardOpenOption.SYNC, NOFOLLOW_LINKS)
}

/** Only immutable package files belong to a swap. The journal never includes bindings or Bot settings. */
private class PackageTree(
    val version: String,
    val digest: String,
    val skills: List<BotMarketSkill>,
    val license: String,
    val installation: String?,
) {
    fun matches(source: PersonalBotMarketSource) =
        source.versionId == version && source.releaseDigest == digest && source.skills == skills

    fun encode() = JSONObject().put("version", version).put("digest", digest).put("license", license)
        .put("installation", installation).put("skills", org.json.JSONArray().apply {
            skills.forEach { put(JSONObject().put("name", it.name).put("sha256", it.sha256)) }
        })

    /** Refuse unexpected paths, including empty folders, and never follow links.
     * Partial mode is only for interrupted writes or cleanup in private staging. */
    fun verify(root: File, marker: String? = null, partial: Boolean = false) {
        fun entries(dir: File, names: Set<String>): Set<String> {
            check(dir.directory())
            val found = checkNotNull(dir.list()).toSet()
            check(if (partial) names.containsAll(found) else names == found)
            return found
        }
        val names = entries(root, buildSet {
            add("LICENSE")
            if (installation != null) add(MARKET_INSTALLATION_FILE)
            if (skills.isNotEmpty()) add("skills")
            if (marker != null) add(marker)
        })
        if ("LICENSE" in names) check(marketFileDigest(root.resolve("LICENSE").bytes()) == license)
        if (MARKET_INSTALLATION_FILE in names) {
            check(marketFileDigest(root.resolve(MARKET_INSTALLATION_FILE).bytes(2048)) == installation)
        }
        if ("skills" in names) {
            val base = root.resolve("skills")
            val present = entries(base, skills.mapTo(mutableSetOf()) { it.name })
            for (skill in skills) {
                if (skill.name !in present) continue
                val folder = base.resolve(skill.name)
                if ("SKILL.md" in entries(folder, setOf("SKILL.md"))) {
                    check(marketFileDigest(folder.resolve("SKILL.md").bytes()) == skill.sha256)
                }
            }
        }
    }

    companion object {
        fun installed(root: File, source: PersonalBotMarketSource, installer: String): PackageTree {
            check(root.directory())
            val license = root.resolve("LICENSE").bytes()
            check(license.decodeToString(throwOnInvalidSequence = true).removePrefix("\uFEFF").isNotBlank())
            val licenseHash = marketFileDigest(license)
            val identity = root.resolve(MARKET_INSTALLATION_FILE)
            // Pre-binding releases have no receipt. Their first reviewed upgrade writes one.
            val hash = if (identity.absent()) null else {
                val bytes = identity.bytes(2048)
                val data = JSONObject(bytes.decodeToString(throwOnInvalidSequence = true))
                check(data.length() == 5 && data.get("installer") == installer && data.get("listingId") == source.listingId &&
                    data.get("versionId") == source.versionId && data.get("releaseDigest") == source.releaseDigest &&
                    data.get("licenseSha256") == licenseHash)
                marketFileDigest(bytes)
            }
            return PackageTree(source.versionId, source.releaseDigest, source.skills, licenseHash, hash)
                .also { it.verify(root) }
        }

        fun decode(data: JSONObject): PackageTree {
            val list = data.getJSONArray("skills")
            check(list.length() <= 100)
            val skills = List(list.length()) {
                val row = list.getJSONObject(it)
                BotMarketSkill(row.get("name") as String, row.get("sha256") as String)
            }
            check(skills.distinctBy { it.name.lowercase() }.size == skills.size)
            return PackageTree(data.get("version") as String, data.get("digest") as String, skills,
                data.get("license") as String, data.opt("installation") as String?).also {
                check(botMarketIdentifier.matches(it.version) && botMarketDigest.matches(it.digest) &&
                    botMarketDigest.matches(it.license) && (it.installation == null || botMarketDigest.matches(it.installation)))
            }
        }
    }
}

/**
 * ProjectStore serializes access. The atomic project.json rename is the commit point.
 * Only market-package moves. A crash between either rename and the manifest write
 * is resolved against the version in the persisted project, never a UI snapshot.
 */
internal class BotMarketUpgradeTransaction private constructor(
    private val project: File,
    private val receipt: String,
    private val previous: PackageTree,
    private val next: PackageTree,
) {
    private val folder = journal(project)
    private val proof = folder.resolve(RECEIPT)
    private val staged = folder.resolve(MARKET_PACKAGE_DIR)
    private val backup = folder.resolve("previous")
    private val live = project.resolve(MARKET_PACKAGE_DIR)
    private val marker = ".swap-" + marketFileDigest(receipt.toByteArray())

    private fun marked(dir: File, role: String): Boolean = dir.directory() &&
        dir.resolve(marker).bytes(16).decodeToString() == role

    private fun move(from: File, to: File, role: String) {
        check(project.directory() && folder.directory() && marked(from, role) && to.absent())
        Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE)
    }

    fun stage(files: ReviewedBotFiles) {
        Files.createDirectory(folder.toPath())
        proof.createProof(receipt)
        files.install(folder) { it.resolve(marker).createProof(NEW) }
    }

    /** Run inside the writer's publication guard after its temporary manifest has been validated and synced. */
    fun publish(guard: () -> Unit, commit: () -> Unit) {
        check(folder.directory() && proof.bytes(32 * 1024).decodeToString() == receipt && project.directory())
        next.verify(staged, marker)
        previous.verify(live)
        guard()
        live.resolve(marker).createProof(OLD)
        move(live, backup, OLD)
        move(staged, live, NEW)
        guard()
        commit()
    }

    private fun discard(dir: File, tree: PackageTree, role: String) {
        if (dir.absent()) return
        check(dir.directory())
        if (dir.list()?.isEmpty() == true) {
            Files.delete(dir.toPath())
            return
        }
        check(marked(dir, role))
        tree.verify(dir, marker, partial = true)
        // Delete only the explicit inventory. Even a late extra file must survive.
        for (skill in tree.skills) {
            Files.deleteIfExists(dir.resolve(skill.path).toPath())
            Files.deleteIfExists(dir.resolve("skills").resolve(skill.name).toPath())
        }
        if (tree.skills.isNotEmpty()) Files.deleteIfExists(dir.resolve("skills").toPath())
        Files.deleteIfExists(dir.resolve("LICENSE").toPath())
        if (tree.installation != null) Files.deleteIfExists(dir.resolve(MARKET_INSTALLATION_FILE).toPath())
        Files.delete(dir.resolve(marker).toPath())
        Files.delete(dir.toPath())
    }

    private fun settle(committed: Boolean) {
        if (!committed && !backup.absent()) {
            check(marked(backup, OLD))
            previous.verify(backup, marker)
            if (!live.absent()) {
                next.verify(live, marker)
                move(live, staged, NEW)
            }
            move(backup, live, OLD)
        }
        if (committed) {
            check(live.directory() && staged.absent())
            next.verify(live, marker.takeUnless { live.resolve(it).absent() })
        }
        if (!live.resolve(marker).absent()) {
            check(marked(live, if (committed) NEW else OLD))
            Files.delete(live.resolve(marker).toPath())
        }
        // A failed cleanup must not reverse a committed save or discard unrecognized files.
        try {
            if (committed) discard(backup, previous, OLD) else discard(staged, next, NEW)
            check(folder.list()?.toSet() == setOf(RECEIPT))
            Files.delete(proof.toPath())
            Files.delete(folder.toPath())
        } catch (_: Exception) {
            // Retry the marked private directory on the next load.
        }
    }

    companion object {
        private const val OLD = "previous"
        private const val NEW = "replacement"
        private const val RECEIPT = "receipt"
        private fun journal(project: File) = File(project.parentFile, ".market-upgrade-" + project.name)

        fun prepare(project: File, source: PersonalBotMarketSource, files: ReviewedBotFiles): BotMarketUpgradeTransaction {
            check(project.directory() && project.parentFile!!.directory() && journal(project).absent())
            val old = PackageTree.installed(project.resolve(MARKET_PACKAGE_DIR), source, requireNotNull(files.installer))
            val replacement = PackageTree(files.source.versionId, files.source.releaseDigest, files.source.skills,
                marketFileDigest(files.licenseText.toByteArray()), marketFileDigest(requireNotNull(files.installation).toByteArray()))
            val receipt = JSONObject().put("project", project.name).put("listing", source.listingId)
                .put("nonce", UUID.randomUUID().toString()).put(OLD, old.encode()).put(NEW, replacement.encode()).toString()
            return BotMarketUpgradeTransaction(project, receipt, old, replacement)
        }

        fun recover(project: File, record: ProjectRecord) {
            val folder = journal(project)
            if (folder.absent()) return
            check(folder.directory() && project.directory() && project.parentFile!!.directory())
            if (folder.list()?.isEmpty() == true) {
                Files.delete(folder.toPath())
                return
            }
            val receipt = folder.resolve(RECEIPT).bytes(32 * 1024).decodeToString(throwOnInvalidSequence = true)
            val data = JSONObject(receipt)
            val source = checkNotNull(record.personalBot?.market)
            check(data.get("project") == record.id && data.get("listing") == source.listingId)
            val old = PackageTree.decode(data.getJSONObject(OLD))
            val replacement = PackageTree.decode(data.getJSONObject(NEW))
            check(old.version != replacement.version && (old.matches(source) || replacement.matches(source)))
            BotMarketUpgradeTransaction(project, receipt, old, replacement).settle(replacement.matches(source))
        }
    }
}
