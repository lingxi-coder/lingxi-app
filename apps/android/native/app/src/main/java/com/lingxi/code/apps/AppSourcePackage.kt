package com.lingxi.code.apps

import kotlinx.coroutines.ensureActive
import org.apache.commons.compress.archivers.zip.ZipArchiveEntry
import org.apache.commons.compress.archivers.zip.ZipFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import java.util.zip.CRC32
import kotlin.coroutines.coroutineContext

private const val MAX_LOCAL_FILE = 25L * 1024 * 1024
private const val MAX_EXPANDED_SOURCE = 100L * 1024 * 1024

/** Unsigned local ZIPs have no trusted digest. Check their directory first and verify CRC
 * while extracting to the caller's private staging directory. No execution grant is implied.
 */
internal suspend fun unpackLocalAppSource(
    archive: File, output: File,
    openEntry: (ZipFile, ZipArchiveEntry) -> InputStream = { zip, entry -> zip.getInputStream(entry) },
) {
    require(archive.length() <= MAX_LOCAL_FILE) { "Source archive exceeds 25 MB" }
    extractAppSource(archive, output, null, openEntry)
}

internal suspend fun unpackAppSource(archive: File, output: File, inventory: JSONArray) {
    val files = (0 until inventory.length()).associate { index -> inventory.getJSONObject(index).let { it.getString("path") to it } }
    require(files.size == inventory.length() && "lingxi-app.json" in files) { "Invalid source inventory" }
    extractAppSource(archive, output, files) { zip, entry -> zip.getInputStream(entry) }
}

private suspend fun extractAppSource(
    archive: File, output: File, inventory: Map<String, JSONObject>?,
    openEntry: (ZipFile, ZipArchiveEntry) -> InputStream,
) {
    val names = mutableSetOf<String>()
    val files = linkedMapOf<String, ZipArchiveEntry>()
    var declared = 0L
    ZipFile.builder().setFile(archive).get().use { zip ->
        for (entry in zip.entries.asSequence()) {
            coroutineContext.ensureActive()
            val name = entry.name
            require(!name.startsWith('/') && !name.contains('\\') && !name.contains(':') &&
                name.trimEnd('/').split('/').all { it.isNotEmpty() && it != "." && it != ".." }) { "Invalid package path" }
            if (inventory == null) {
                require(names.size < 2000) { "Too many source package entries" }
                val normalized = java.text.Normalizer.normalize(name.trimEnd('/'), java.text.Normalizer.Form.NFC).lowercase(java.util.Locale.ROOT)
                require(names.add(normalized)) { "Ambiguous or duplicate package path" }
            }
            require(!entry.isUnixSymlink && !entry.generalPurposeBit.usesEncryption() && zip.canReadEntryData(entry)) { "Unsupported package entry" }
            if (entry.isDirectory) continue
            require(files.put(name, entry) == null) { "Duplicate package file" }
            if (inventory == null) {
                require(entry.size in 0..MAX_LOCAL_FILE) { "Expanded source package is too large" }
            } else {
                val expected = requireNotNull(inventory[name]) { "Undeclared package file" }
                require(entry.size in 0..MAX_EXPANDED_SOURCE && entry.size == expected.getLong("sizeBytes")) { "Invalid file size" }
            }
            declared += entry.size
            require(declared <= MAX_EXPANDED_SOURCE) { "Expanded source package is too large" }
        }
        require("lingxi-app.json" in files && (inventory == null || files.keys == inventory.keys)) { "Incomplete package" }

        val buffer = ByteArray(32768)
        var total = 0L
        for ((name, entry) in files) {
            coroutineContext.ensureActive()
            val expected = inventory?.getValue(name)
            val file = File(output, name)
            check(file.parentFile!!.isDirectory || file.parentFile!!.mkdirs())
            val digest = expected?.let { MessageDigest.getInstance("SHA-256") }
            val crc = CRC32()
            var size = 0L
            openEntry(zip, entry).use { input -> file.outputStream().use { out ->
                while (true) {
                    coroutineContext.ensureActive()
                    val count = input.read(buffer)
                    if (count < 0) break
                    total += count
                    size += count
                    require(total <= MAX_EXPANDED_SOURCE && size <= entry.size) { "Package exceeds declared size" }
                    crc.update(buffer, 0, count)
                    digest?.update(buffer, 0, count)
                    out.write(buffer, 0, count)
                }
            } }
            require(size == entry.size && crc.value == entry.crc) { "Damaged source package" }
            if (expected != null) {
                require(checkNotNull(digest).digest().joinToString("") { "%02x".format(it) } == expected.getString("sha256")) { "Package file hash mismatch" }
            }
            val executable = expected?.optBoolean("executable", false) ?: (entry.unixMode and 73 != 0)
            require(file.setExecutable(executable, true)) { "Cannot apply package file permissions" }
        }
        coroutineContext.ensureActive()
    }
}
