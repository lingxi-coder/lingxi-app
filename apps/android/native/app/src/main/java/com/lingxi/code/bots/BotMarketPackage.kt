package com.lingxi.code.bots

import com.lingxi.code.market.MarketException
import com.lingxi.code.project.botMarketIdentifier
import com.lingxi.code.project.botMarketVersion
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

internal data class BotMarketDraftSkill(val name: String, val text: String) {
    val path get() = "skills/$name/SKILL.md"

    fun validated(): BotMarketDraftSkill {
        val skill = copy(name = name.trim())
        val directory = skill.name
        if (!skillDirectory.matches(directory) || ".." in directory || directory.endsWith('.') ||
            privateDirectory.matches(directory) || forbiddenDirectory.containsMatchIn(directory) ||
            !text.validPublicText(MAX_FILE_BYTES)) invalidExtras()
        if (forbiddenBotText.containsMatchIn(skill.path) || forbiddenBotText.containsMatchIn(text)) {
            throw MarketException("SECRET_MATERIAL_FORBIDDEN")
        }
        return skill
    }
}

/** The export reads only explicitly public fields. No path, credential or workspace is an input. */
internal data class BotMarketDraft(
    val name: String,
    val summary: String,
    val persona: String,
    val version: String = "1.0.0",
    val license: String = "",
    val licenseText: String = "",
    val skills: List<BotMarketDraftSkill> = emptyList(),
    val resources: List<String> = emptyList(),
    val examples: List<String> = emptyList(),
) {
    fun normalized() = copy(
        name = name.trim(), summary = summary.trim(), version = version.trim(), license = license.trim(),
        skills = skills.map { it.copy(name = it.name.trim()) },
        resources = resources.map { it.trim() }, examples = examples.map { it.trim() },
    )
    fun listing() = JSONObject().put("name", name).put("summary", summary)
        .put("description", summary).put("instructions", "").put("category", "tools")
}

internal fun botMarketHash(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

// Explicit ASCII boundaries match the market's JavaScript scan even for tokens next to Chinese text.
internal val forbiddenBotText = Regex(
    """-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|"type"\s*:\s*"service_account"|(?<![A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_])|(?:credentialSlot|ownerUid|sessionId|bindingId|api[_-]?key|access[_-]?token|password)["']?\s*[=:]|(?:/Users/|/home/|/data/(?:user|data)/|/storage/emulated/|/var/mobile/|[A-Z]:\\Users\\)""",
    RegexOption.IGNORE_CASE,
)

private const val MAX_FILE_BYTES = 1024 * 1024
private const val MAX_ZIP_BYTES = 25 * MAX_FILE_BYTES
private val skillDirectory = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
// The market applies both its Bot policy and publicSourcePath to every directory component.
private val privateDirectory = Regex(
    """(?i)memory|memories|state|bindings|sessions?|chats?|history|node_modules|vendor|venv|__pycache__|data|runtime|workspaces|revisions|logs|transcripts|browser|profiles?|cookies|cache|caches|tmp|temp""",
)
private val forbiddenDirectory = Regex(
    """(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|(^|[._-])(credentials?|secrets?|tokens?|private[-_]?keys?|service[-_]?account|id_rsa|id_ed25519)([._-]|$)|\.(sqlite3?|db|db3|jsonl|pem|p12|pfx|key|keystore|jks|log)$""",
)

private fun invalidExtras(): Nothing = throw MarketException("INVALID_BOT_EXTRAS")

private fun String.validPublicText(maxBytes: Int = Int.MAX_VALUE): Boolean =
    length <= maxBytes && '\u0000' !in this && removePrefix("\uFEFF").isNotBlank() &&
        toByteArray().let { it.size <= maxBytes && it.decodeToString() == this }

private fun BotMarketDraft.validateExtras() {
    if (skills.sumOf { it.text.length.toLong() } >= MAX_ZIP_BYTES ||
        skills.distinctBy { it.name.lowercase() }.size != skills.size ||
        resources.distinct().size != resources.size || resources.any { !botMarketIdentifier.matches(it) } ||
        examples.distinct().size != examples.size || examples.any { !it.validPublicText(2_000) }) invalidExtras()
    skills.forEach { it.validated() }
    if (resources.any(forbiddenBotText::containsMatchIn) || examples.any(forbiddenBotText::containsMatchIn)) {
        throw MarketException("SECRET_MATERIAL_FORBIDDEN")
    }
}

internal class BotMarketPackage private constructor(
    val draft: BotMarketDraft,
    val manifest: String,
    val inventory: String,
    private val content: ByteArray,
) {
    val sha256 = botMarketHash(content)
    val reviewDigest = botMarketHash((sha256 + botCanonical(draft.listing())).toByteArray())
    val byteCount get() = content.size

    fun releaseDigest(hash: String = sha256) = botMarketHash(botCanonical(JSONObject()
        .put("schema", 1).put("artifactSha256", hash).put("manifest", JSONObject(manifest))
        .put("files", JSONArray(inventory)).put("dependencies", JSONArray())).toByteArray())
    fun bytes(): ByteArray = content.copyOf()
    fun versionBody(): JSONObject = JSONObject().put("format", "zip").put("filename", "source.zip")
        .put("sizeBytes", content.size).put("sha256", sha256).put("notes", "Bot " + draft.version + "\n" + draft.summary)

    private class PackageFile(val path: String, val text: String) {
        val sizeBytes: Int
        private val sha256: String

        init {
            val bytes = text.toByteArray()
            sizeBytes = bytes.size
            sha256 = botMarketHash(bytes)
        }

        fun metadata() = JSONObject().put("path", path).put("sizeBytes", sizeBytes).put("sha256", sha256)
    }

    companion object {
        private fun readOnly(tool: String) = JSONObject().put("tool", tool).put("operations", JSONArray().put("read"))

        /** Immutable stored ZIP with fixed timestamps so acknowledgement loss can replay exactly the reviewed bytes. */
        fun prepare(input: BotMarketDraft): BotMarketPackage {
            if (input.skills.size > 100 || input.resources.size > 100 || input.examples.size > 20) invalidExtras()
            val draft = input.normalized()
            val fields = listOf(draft.name, draft.summary, draft.persona, draft.version, draft.license, draft.licenseText)
            if (draft.name.length > 60 || !draft.name.validPublicText() || draft.name.any { it.code < 32 || it.code == 127 } ||
                draft.summary.codePointCount(0, draft.summary.length) > 160 || !draft.summary.validPublicText() ||
                draft.version.length > 128 || !draft.version.matches(botMarketVersion) ||
                !draft.license.validPublicText(128) || !draft.licenseText.validPublicText(MAX_FILE_BYTES) ||
                !draft.persona.validPublicText(64 * 1024)) throw MarketException("INVALID_BOT_FIELDS")
            if (fields.any(forbiddenBotText::containsMatchIn)) throw MarketException("SECRET_MATERIAL_FORBIDDEN")
            draft.validateExtras()
            val files = listOf(PackageFile("persona.md", draft.persona), PackageFile("LICENSE", draft.licenseText)) +
                draft.skills.map { PackageFile(it.path, it.text) }
            val inventory = JSONArray()
            files.forEach { inventory.put(it.metadata()) }
            val skills = JSONArray()
            draft.skills.forEach { skills.put(JSONObject().put("path", it.path)) }
            val resources = JSONArray()
            draft.resources.forEach { resources.put(JSONObject().put("id", it).put("binding", "installer").put("required", true)) }
            val capabilities = JSONArray().put(readOnly("chat.read_messages"))
            if (draft.resources.isNotEmpty()) capabilities.put(readOnly("shared_resource.search"))
            val runtime = JSONObject().put("minimumBotPackageVersion", 1).put("requiresTeamExecutionVersion", 2)
                .put("hostingTargets", JSONArray(listOf("macos", "windows", "linux")))
                .put("memberClients", JSONArray(listOf("web", "desktop", "ios", "android")))
            val manifest = botCanonical(JSONObject().put("kind", "bot").put("schema", 1).put("name", draft.name)
                .put("version", draft.version).put("license", draft.license).put("licenseFile", "LICENSE")
                .put("entry", "persona.md").put("skills", skills).put("resources", resources)
                .put("examples", JSONArray(draft.examples)).put("runtime", runtime).put("files", inventory)
                .put("capabilities", capabilities))
            if (forbiddenBotText.containsMatchIn(manifest)) throw MarketException("SECRET_MATERIAL_FORBIDDEN")
            val archive = files + PackageFile("lingxi-bot.json", manifest)
            val payloadSize = archive.sumOf { it.sizeBytes }
            if (payloadSize > MAX_ZIP_BYTES) invalidExtras()
            // STORED entries need room for both headers and their path. Avoid doubling a large backing buffer.
            val output = ByteArrayOutputStream(payloadSize + 256 * archive.size + 22)
            val allFiles = JSONArray()
            ZipOutputStream(output).use { zip ->
                for (file in archive.sortedBy { it.path }) {
                    val bytes = file.text.toByteArray()
                    allFiles.put(file.metadata().put("executable", false))
                    zip.putNextEntry(ZipEntry(file.path).apply {
                        method = ZipEntry.STORED
                        time = 0L
                        size = bytes.size.toLong()
                        compressedSize = size
                        crc = CRC32().apply { update(bytes) }.value
                    })
                    zip.write(bytes)
                    zip.closeEntry()
                }
            }
            if (output.size() > MAX_ZIP_BYTES) invalidExtras()
            return BotMarketPackage(draft, manifest, botCanonical(allFiles), output.toByteArray())
        }
    }
}
