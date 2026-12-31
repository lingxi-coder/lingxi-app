package com.lingxi.code.bots

import com.lingxi.code.market.MarketException
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** The export reads only explicitly public fields. No path, credential or workspace is an input. */
internal data class BotMarketDraft(
    val name: String,
    val summary: String,
    val persona: String,
    val version: String = "1.0.0",
    val license: String = "",
    val licenseText: String = "",
) {
    fun normalized() = copy(name = name.trim(), summary = summary.trim(), version = version.trim(), license = license.trim())
    fun listing() = JSONObject().put("name", name).put("summary", summary)
        .put("description", summary).put("instructions", "").put("category", "tools")
}

internal fun botMarketHash(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

internal val forbiddenBotText = Regex(
    """-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|"type"\s*:\s*"service_account"|\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{35})\b|(?:credentialSlot|ownerUid|sessionId|bindingId|api[_-]?key|access[_-]?token|password)["']?\s*[=:]|(?:/Users/|/home/|/data/(?:user|data)/|/storage/emulated/|/var/mobile/|[A-Z]:\\Users\\)""",
    RegexOption.IGNORE_CASE,
)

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

    private class PackageFile(val path: String, text: String) {
        val bytes = text.toByteArray()
        private val sha256 = botMarketHash(bytes)
        fun metadata() = JSONObject().put("path", path).put("sizeBytes", bytes.size).put("sha256", sha256)
    }

    companion object {
        /** Immutable stored ZIP with fixed timestamps so acknowledgement loss can replay exactly the reviewed bytes. */
        fun prepare(input: BotMarketDraft): BotMarketPackage {
            val draft = input.normalized()
            val fields = listOf(draft.name, draft.summary, draft.persona, draft.version, draft.license, draft.licenseText)
            if (fields.any { it.isBlank() || '\u0000' in it || it.toByteArray().decodeToString() != it } ||
                draft.name.length > 60 || draft.name.any { it.code < 32 || it.code == 127 } ||
                draft.summary.codePointCount(0, draft.summary.length) > 160 ||
                draft.version.length > 128 || !draft.version.matches(Regex("""[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?""")) ||
                draft.license.toByteArray().size > 128 || draft.licenseText.toByteArray().size > 1024 * 1024 ||
                draft.persona.toByteArray().size > 64 * 1024) throw MarketException("INVALID_BOT_FIELDS")
            if (fields.any(forbiddenBotText::containsMatchIn)) throw MarketException("SECRET_MATERIAL_FORBIDDEN")
            val files = listOf(PackageFile("persona.md", draft.persona), PackageFile("LICENSE", draft.licenseText))
            val inventory = JSONArray()
            files.forEach { inventory.put(it.metadata()) }
            val runtime = JSONObject().put("minimumBotPackageVersion", 1).put("requiresTeamExecutionVersion", 2)
                .put("hostingTargets", JSONArray(listOf("macos", "windows", "linux")))
                .put("memberClients", JSONArray(listOf("web", "desktop", "ios", "android")))
            val manifest = botCanonical(JSONObject().put("kind", "bot").put("schema", 1).put("name", draft.name)
                .put("version", draft.version).put("license", draft.license).put("licenseFile", "LICENSE")
                .put("entry", "persona.md").put("skills", JSONArray()).put("resources", JSONArray())
                .put("examples", JSONArray()).put("runtime", runtime).put("files", inventory)
                .put("capabilities", JSONArray().put(JSONObject().put("tool", "chat.read_messages")
                    .put("operations", JSONArray().put("read")))))
            val archive = files + PackageFile("lingxi-bot.json", manifest)
            val output = ByteArrayOutputStream()
            val allFiles = JSONArray()
            ZipOutputStream(output).use { zip ->
                for (file in archive.sortedBy { it.path }) {
                    val bytes = file.bytes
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
            return BotMarketPackage(draft, manifest, botCanonical(allFiles), output.toByteArray())
        }
    }
}
