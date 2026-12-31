package com.lingxi.code.project

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardOpenOption
import java.security.MessageDigest

internal val botMarketIdentifier = Regex("[A-Za-z0-9_-]{1,128}")
internal val botMarketDigest = Regex("[a-f0-9]{64}")
internal val botMarketVersion = Regex("""[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?""")
private val skillPattern = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,63}")

data class BotMarketSkill(val name: String, val sha256: String) {
    val command get() = "market:$name"
    val path get() = "skills/$name/SKILL.md"
    init {
        require(skillPattern.matches(name) && ".." !in name && botMarketDigest.matches(sha256))
    }
}

data class BotMarketResource(val id: String, val required: Boolean, val text: String? = null)

private fun String.fits(bytes: Int) = length <= bytes && '\u0000' !in this && toByteArray().let {
    it.size <= bytes && it.decodeToString() == this
}

/** Only installer-supplied text is a resource grant. IDs in the package are never local paths. */
data class PersonalBotMarketSource(
    val listingId: String,
    val versionId: String,
    val releaseDigest: String,
    val version: String,
    val license: String,
    val skills: List<BotMarketSkill>,
    val resources: List<BotMarketResource>,
    val examples: List<String>,
) {
    init {
        require(botMarketIdentifier.matches(listingId) && botMarketIdentifier.matches(versionId) && botMarketDigest.matches(releaseDigest))
        require(version.length <= 128 && botMarketVersion.matches(version) && license.isNotBlank() && license.fits(128))
        require(skills.size <= 100 && skills.distinctBy { it.name.lowercase() }.size == skills.size)
        require(resources.size <= 100 && resources.distinctBy { it.id }.size == resources.size &&
            resources.all { botMarketIdentifier.matches(it.id) })
        // The market schema counts UTF-16 units for examples and UTF-8 bytes for bindings.
        require(examples.size <= 20 && examples.all {
            it.length <= 2_000 && '\u0000' !in it && it.toByteArray().decodeToString() == it
        })
    }

    internal fun validGrants() = resources.all { row ->
        row.text == null || (row.text.isNotBlank() && row.text.fits(16 * 1024))
    } && resources.sumOf { it.text?.toByteArray()?.size ?: 0 } <= 64 * 1024

    internal fun withoutGrants() = copy(resources = resources.map { it.copy(text = null) })

    internal fun encode() = JSONObject().put("listingId", listingId).put("versionId", versionId)
        .put("releaseDigest", releaseDigest).put("version", version).put("license", license)
        .put("skills", JSONArray().also { rows ->
            skills.forEach { rows.put(JSONObject().put("name", it.name).put("sha256", it.sha256)) }
        }).put("resources", JSONArray().also { rows ->
            resources.forEach { rows.put(JSONObject().put("id", it.id).put("required", it.required).put("text", it.text)) }
        }).put("examples", JSONArray(examples))

    internal companion object {
        fun decode(obj: JSONObject): PersonalBotMarketSource {
            require(obj.length() == 8)
            val skills = obj.getJSONArray("skills")
            val resources = obj.getJSONArray("resources")
            val examples = obj.getJSONArray("examples")
            require(skills.length() <= 100 && resources.length() <= 100 && examples.length() <= 20)
            return PersonalBotMarketSource(
                obj.get("listingId") as String, obj.get("versionId") as String, obj.get("releaseDigest") as String,
                obj.get("version") as String, obj.get("license") as String,
                List(skills.length()) { skills.getJSONObject(it).run {
                    require(length() == 2)
                    BotMarketSkill(get("name") as String, get("sha256") as String)
                } },
                List(resources.length()) { resources.getJSONObject(it).run {
                    require(length() == if (has("text")) 3 else 2)
                    BotMarketResource(get("id") as String, get("required") as Boolean, if (has("text")) get("text") as String else null)
                } },
                List(examples.length()) { examples.get(it) as String },
            ).also { require(it.validGrants()) }
        }
    }
}

internal const val MARKET_PACKAGE_DIR = "market-package"
internal fun marketFileDigest(bytes: ByteArray) =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

/** One in-memory, account-bound authorization, never serialized into an ordinary draft. */
internal class ReviewedBotFiles(
    val source: PersonalBotMarketSource,
    val licenseText: String,
    val readSkill: (BotMarketSkill) -> String,
    val authorized: () -> Boolean,
) {
    fun install(project: File) {
        check(authorized())
        val directory = Files.createDirectory(File(project, MARKET_PACKAGE_DIR).toPath())
        fun write(path: java.nio.file.Path, text: String, expectedHash: String? = null) {
            require(text.fits(1024 * 1024))
            val bytes = text.toByteArray()
            if (expectedHash != null) require(marketFileDigest(bytes) == expectedHash)
            Files.write(path, bytes, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)
        }
        write(directory.resolve("LICENSE"), licenseText)
        if (source.skills.isNotEmpty()) {
            val root = Files.createDirectory(directory.resolve("skills"))
            for (skill in source.skills) {
                check(authorized())
                val file = Files.createDirectory(root.resolve(skill.name)).resolve("SKILL.md")
                write(file, readSkill(skill), skill.sha256)
            }
        }
        check(authorized())
    }
}

/** Never follow a link when removing a package, including one inserted inside a skill directory. */
internal fun deleteMarketTree(root: File, marker: File) {
    val directory = root.toPath()
    if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) return
    Files.walkFileTree(directory, object : java.nio.file.SimpleFileVisitor<java.nio.file.Path>() {
        override fun visitFile(file: java.nio.file.Path, attrs: java.nio.file.attribute.BasicFileAttributes): java.nio.file.FileVisitResult {
            if (file != marker.toPath()) Files.delete(file)
            return java.nio.file.FileVisitResult.CONTINUE
        }
        override fun postVisitDirectory(dir: java.nio.file.Path, exc: java.io.IOException?): java.nio.file.FileVisitResult {
            if (exc != null) throw exc
            if (dir == directory) Files.delete(marker.toPath())
            Files.delete(dir)
            return java.nio.file.FileVisitResult.CONTINUE
        }
    })
}
