package com.lingxi.code.bots

import com.lingxi.code.project.BotMarketResource
import com.lingxi.code.project.BotMarketSkill
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ReviewedBotFiles
import com.lingxi.code.project.ReviewedBotSkills
import com.lingxi.code.project.botMarketDigest
import kotlinx.coroutines.ensureActive
import org.apache.commons.compress.archivers.zip.ZipArchiveEntry
import org.apache.commons.compress.archivers.zip.ZipFile
import org.apache.commons.compress.utils.SeekableInMemoryByteChannel
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.text.Normalizer
import java.util.zip.CRC32
import kotlin.coroutines.coroutineContext

private const val MANIFEST = "lingxi-bot.json"
private const val MAX_TEXT = 1024 * 1024
private const val MAX_EXPANDED = 100 * MAX_TEXT
private val privatePaths = Regex("""(?i)memory|memories|state|bindings|credentials?|sessions?|chats?|history|\.git|\.env""")
private val allowedText = Regex("""(?i).+\.(md|txt)|LICENSE|NOTICE""")
private val skillPath = Regex("""skills/([^/]+)/SKILL\.md""")

private fun JSONObject.exact(vararg keys: String) = apply { check(length() == keys.size && keys.all(::has)) }
private fun JSONObject.string(field: String) = get(field) as String
private fun <T> JSONObject.rows(field: String, range: IntRange, decode: (Any) -> T): List<T> {
    val array = getJSONArray(field)
    check(array.length() in range)
    return List(array.length()) { decode(array.get(it)) }
}

private fun checkPath(path: String) {
    check(path.isNotEmpty() && path.toByteArray().size <= 240 && Normalizer.isNormalized(path, Normalizer.Form.NFC))
    check(path.none { it.code < 32 || it.code == 127 || it in "\\%?#:" })
    check(path.split('/').all { it.isNotEmpty() && it != "." && it != ".." && !privatePaths.matches(it) })
}

internal data class BotReleaseFile(val path: String, val size: Int, val hash: String)

private fun file(value: Any, inventory: Boolean): BotReleaseFile {
    val obj = value as JSONObject
    if (inventory) {
        obj.exact("path", "sizeBytes", "sha256", "executable")
        check(obj.get("executable") == false)
    } else obj.exact("path", "sizeBytes", "sha256")
    val path = obj.string("path")
    checkPath(path)
    val size = obj.get("sizeBytes") as Int
    val hash = obj.string("sha256")
    check((inventory && path == MANIFEST || allowedText.matches(path)) && size in 0..MAX_TEXT && botMarketDigest.matches(hash))
    return BotReleaseFile(path, size, hash)
}

internal data class CheckedBotRelease(
    val source: PersonalBotMarketSource,
    val name: String,
    val summary: String,
    val personaPath: String,
    val licensePath: String,
    val capabilities: List<String>,
    val manifest: String,
    val files: Map<String, BotReleaseFile>,
    val size: Int,
    val hash: String,
)

/** Only an approved release from the configured v3 market may select the content endpoint. */
internal fun checkedBotRelease(listing: String, version: String, summary: String, release: JSONObject): CheckedBotRelease {
    check(release.get("id") == version && release.get("appId") == listing && release.get("schema") == 3 &&
        release.get("resourceKind") == "bot" && release.string("publishedAt").isNotBlank() &&
        release.getJSONArray("dependencies").length() == 0 && release.get("format") == "zip" &&
        release.get("downloadPath") == "/api/v3/bots/$listing/versions/$version/download")
    val hash = release.string("sha256")
    val size = release.get("sizeBytes") as Int
    check(hash.matches(botMarketDigest) && size in 1..25 * MAX_TEXT)

    val manifest = release.getJSONObject("manifest").exact("kind", "schema", "name", "version", "license",
        "licenseFile", "entry", "skills", "resources", "examples", "runtime", "files", "capabilities")
    val name = manifest.string("name")
    check(manifest.get("kind") == "bot" && manifest.get("schema") == 1 && name.isNotBlank() && name.length <= 60 &&
        name.none { it.code < 32 || it.code == 127 } && summary.length <= 500 && '\u0000' !in summary)
    val runtime = manifest.getJSONObject("runtime").exact("minimumBotPackageVersion", "requiresTeamExecutionVersion",
        "hostingTargets", "memberClients")
    check(runtime.get("minimumBotPackageVersion") == 1 && runtime.get("requiresTeamExecutionVersion") == 2)
    check(runtime.rows("hostingTargets", 1..3) { it as String }.all { it in setOf("macos", "linux", "windows") })
    val clients = runtime.rows("memberClients", 1..4) { it as String }
    check("android" in clients && clients.all { it in setOf("desktop", "web", "android", "ios") })
    val capabilities = manifest.rows("capabilities", 0..2) {
        val row = (it as JSONObject).exact("tool", "operations")
        check(row.rows("operations", 1..1) { op -> op as String }.single() == "read")
        row.string("tool").also { tool -> check(tool in setOf("chat.read_messages", "shared_resource.search")) }
    }
    check(capabilities.distinct().size == capabilities.size)
    val resources = manifest.rows("resources", 0..100) {
        val row = (it as JSONObject).exact("id", "binding", "required")
        check(row.get("binding") == "installer")
        BotMarketResource(row.string("id"), row.get("required") as Boolean)
    }
    val examples = manifest.rows("examples", 0..20) { it as String }
    val declared = manifest.rows("files", 2..200) { file(it, false) }
    val inventory = release.rows("files", declared.size + 1..declared.size + 1) { file(it, true) }
    val files = inventory.associateBy { it.path }
    val folded = files.keys.map { it.lowercase() }.toSet()
    check(folded.size == inventory.size && MANIFEST in files && inventory.sumOf { it.size } <= MAX_EXPANDED)
    check(declared.distinctBy { it.path }.size == declared.size && declared.all { files[it.path] == it })
    check(folded.none { path -> folded.any { it.startsWith("$path/") } })
    val persona = manifest.string("entry")
    val license = manifest.string("licenseFile")
    check(persona != license && persona != MANIFEST && license != MANIFEST &&
        persona in files && license in files && files.getValue(persona).size <= 64 * 1024)
    val skills = manifest.rows("skills", 0..100) {
        val path = (it as JSONObject).exact("path").string("path")
        check(path != persona && path != license)
        val name = checkNotNull(skillPath.matchEntire(path)).groupValues[1]
        BotMarketSkill(name, files.getValue(path).hash)
    }
    val canonical = botCanonical(manifest)
    check(!forbiddenBotText.containsMatchIn(canonical))
    val digest = botMarketHash(botCanonical(JSONObject().put("schema", 1).put("artifactSha256", hash)
        .put("manifest", manifest).put("files", release.getJSONArray("files")).put("dependencies", JSONArray())).toByteArray())
    check(release.get("releaseDigest") == digest)
    val source = PersonalBotMarketSource(listing, version, digest, manifest.string("version"), manifest.string("license"),
        skills, resources, examples)
    return CheckedBotRelease(source, name, summary, persona, license, capabilities, canonical, files, size, hash)
}

private fun zip(bytes: ByteArray) = ZipFile.builder().setSeekableByteChannel(SeekableInMemoryByteChannel(bytes))
    .setUseUnicodeExtraFields(false).get()

private fun ZipFile.readText(entry: ZipArchiveEntry, expected: BotReleaseFile): String {
    check(entry.size == expected.size.toLong())
    val raw = ByteArray(expected.size)
    getInputStream(entry).use { input ->
        var offset = 0
        while (offset < raw.size) {
            val read = input.read(raw, offset, raw.size - offset)
            check(read > 0)
            offset += read
        }
        check(input.read() == -1)
    }
    check(CRC32().apply { update(raw) }.value == entry.crc && botMarketHash(raw) == expected.hash)
    return raw.decodeToString(throwOnInvalidSequence = true).also {
        check('\u0000' !in it && !forbiddenBotText.containsMatchIn(it))
    }
}

private fun checkHeader(bytes: ByteArray, entry: ZipArchiveEntry) {
    val base = entry.localHeaderOffset.toInt()
    val header = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    check(base in 0..bytes.size - 30 && header.getInt(base) == 0x04034b50 &&
        header.getShort(base + 6).toInt() and 1 == 0 && header.getShort(base + 8).toInt() == entry.method)
    val start = base + 30
    val length = header.getShort(base + 26).toInt() and 65535
    check(length == entry.rawName.size && start + length <= bytes.size &&
        bytes.copyOfRange(start, start + length).contentEquals(entry.rawName) &&
        entry.name == entry.rawName.decodeToString(throwOnInvalidSequence = true))
}

/** Limit the central directory before allocating the ZIP reader's entry table. Desktop also rejects ZIP64 and split archives. */
private fun checkDirectory(bytes: ByteArray) {
    val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    fun unsignedShort(offset: Int) = buffer.getShort(offset).toInt() and 65535
    val end = (bytes.size - 22 downTo maxOf(0, bytes.size - 65557)).first {
        buffer.getInt(it) == 0x06054b50 && it + 22 + unsignedShort(it + 20) == bytes.size
    }
    val count = unsignedShort(end + 10)
    var offset = buffer.getInt(end + 16)
    check(buffer.getInt(end + 4) == 0 && count in 1..4000 && unsignedShort(end + 8) == count)
    check(offset >= 0 && buffer.getInt(end + 12) == end - offset)
    repeat(count) {
        check(offset in 0..end - 46 && buffer.getInt(offset) == 0x02014b50)
        offset += 46 + unsignedShort(offset + 28) + unsignedShort(offset + 30) + unsignedShort(offset + 32)
    }
    check(offset == end)
}

/** A verified archive is kept compressed. Even very repetitive skills are only expanded one file at a time. */
internal class VerifiedBotRelease(val release: CheckedBotRelease, private val openArchive: () -> ZipFile) {
    private fun ZipFile.text(path: String) = readText(checkNotNull(getEntry(path)), release.files.getValue(path))

    fun text(path: String) = openArchive().use { it.text(path) }

    private fun openSkills(): ReviewedBotSkills {
        val archive = openArchive()
        return ReviewedBotSkills(archive) { archive.text(it.path) }
    }

    fun draft(authorized: () -> Boolean): PersonalBotDraft {
        check(authorized())
        return openArchive().use { archive ->
            PersonalBotDraft(null, release.name,
                PersonalBotProfile(description = release.summary, persona = archive.text(release.personaPath),
                    market = release.source, skillNames = emptyList()),
                ReviewedBotFiles(release.source, archive.text(release.licensePath), ::openSkills, authorized))
        }
    }
}

internal suspend fun CheckedBotRelease.verify(bytes: ByteArray): VerifiedBotRelease {
    check(bytes.size == size && botMarketHash(bytes) == hash)
    checkDirectory(bytes)
    val seen = mutableSetOf<String>()
    val folders = mutableSetOf<String>()
    val skillFiles = source.skills.mapTo(mutableSetOf()) { it.path }
    zip(bytes).use { archive ->
        for (entry in archive.entries.asSequence()) {
            coroutineContext.ensureActive()
            val path = entry.name
            checkPath(path.removeSuffix("/"))
            val mode = (entry.externalAttributes ushr 16).toInt()
            check(entry.method in setOf(0, 8) && !entry.isUnixSymlink && !entry.generalPurposeBit.usesEncryption() &&
                archive.canReadEntryData(entry))
            checkHeader(bytes, entry)
            if (entry.isDirectory) {
                check(mode and 0xf000 in setOf(0, 0x4000) && entry.size == 0L && folders.add(path) &&
                    files.keys.any { it.startsWith(path) })
                continue
            }
            check(mode and 0xf000 in setOf(0, 0x8000) && mode and 73 == 0 && seen.add(path))
            val text = archive.readText(entry, files.getValue(path))
            if (path in skillFiles || path == licensePath) check(text.removePrefix("\uFEFF").isNotBlank())
            if (path == MANIFEST) check(botCanonical(JSONObject(text)) == manifest)
        }
    }
    check(seen == files.keys)
    return VerifiedBotRelease(this) { zip(bytes) }
}
