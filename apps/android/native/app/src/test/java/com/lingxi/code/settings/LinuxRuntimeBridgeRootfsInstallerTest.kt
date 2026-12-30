package com.lingxi.code.settings

import io.lingxi.mobilelinux.BrandRuntimeProfile
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveOutputStream
import org.apache.commons.compress.compressors.gzip.GzipCompressorOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.MessageDigest

class LinuxRuntimeBridgeRootfsInstallerTest {
    // Fixture DTOs describe JSON inputs; production parsing lives in the SDK.
    private data class AllowlistFixture(
        val path: String,
        val sha256: String,
        val kind: String,
        val sizeBytes: Long?,
    )

    private data class ImmutableFixture(
        val path: String,
        val sha256: String,
        val kind: String,
        val sizeBytes: Long,
    )

    private companion object {
        val brandProfile = BrandRuntimeProfile("lingxi", "lingxi", ".lingxi")
        const val manifestFileName = "rootfs-manifest.json"
        const val sbomFileName = "rootfs.spdx.json"
        const val sourcePinsFileName = "mobile-linux-pins.json"
    }

    private inner class BusyboxArchive(
        busybox: ByteArray = "busybox".toByteArray(StandardCharsets.UTF_8),
        archiveLink: String = "/bin/busybox",
        manifestLink: String = "/bin/busybox",
        manifestSha: String? = null,
    ) {
        val name = "alpine-minirootfs-3.21.3-aarch64.tar.gz"
        val bytes = tarGz(
            TarSpec.file("bin/busybox", busybox, 493),
            TarSpec.symlink("bin/sh", archiveLink),
        )
        val actualSha = sha256(bytes)
        val manifest = manifestJson(
            archiveName = name,
            archiveBytes = bytes,
            immutableFiles = listOf(
                immutableFile("/bin/busybox", busybox),
                immutableSymlink("/bin/sh", manifestLink),
            ),
            executableAllowlist = listOf(
                AllowlistFixture(
                    path = "/bin/busybox",
                    sha256 = sha256(busybox),
                    kind = "interpreter",
                    sizeBytes = busybox.size.toLong(),
                ),
            ),
            archiveSha256 = manifestSha ?: actualSha,
        )

        fun stage(managedRoot: File) =
            BundledRootfsInstaller.stage(
                managedRoot = managedRoot,
                expectedRootfsVersion = "3.21.3",
                expectedArchiveSha = actualSha,
                expectedManifestAbi = "arm64",
                expectedBrandProfile = brandProfile,
                archiveName = name,
                manifestJson = manifest,
                sbomJson = sbomJson("busybox"),
                copyArchive = { target -> target.writeBytes(bytes) },
            )
    }

    private fun withRoot(prefix: String, check: (File) -> Unit) {
        val root = Files.createTempDirectory(prefix).toFile()
        try {
            check(root)
        } finally {
            root.deleteRecursively()
        }
    }

    private fun assertUnpublished(managedRoot: File) {
        assertFalse(File(managedRoot, "staged/3.21.3").exists())
        assertFalse(File(managedRoot, manifestFileName).exists())
    }

    @Test
    fun stage_mapsAbsoluteGuestSymlinksInsideExtractionRoot_andPersistsManifest() {
        withRoot("rootfs-stage-success") { managedRoot ->
            val busybox = "#!/bin/sh\necho busybox\n".toByteArray(StandardCharsets.UTF_8)
            val result = BusyboxArchive(busybox).stage(managedRoot)
            val stagedRoot = result.stagedRoot.toPath()
            assertTrue(Files.isRegularFile(stagedRoot.resolve("bin/busybox")))
            assertEquals(
                "busybox",
                Files.readSymbolicLink(stagedRoot.resolve("bin/sh")).toString(),
            )
            assertTrue(Files.isExecutable(stagedRoot.resolve("bin/sh")))
            assertTrue(File(managedRoot, manifestFileName).isFile)
            assertEquals(2, result.verifiedFiles)
        }
    }

    @Test
    fun stage_rejectsAbsoluteGuestSymlinkEscapes() {
        withRoot("rootfs-stage-escape") { managedRoot ->
            val archive = BusyboxArchive(archiveLink = "/../../etc/passwd")
            assertThrows(IllegalStateException::class.java) { archive.stage(managedRoot) }
            assertUnpublished(managedRoot)
        }
    }

    @Test
    fun stage_rejectsManifestArchiveMismatch_withoutPublishingState() {
        withRoot("rootfs-stage-archive-mismatch") { managedRoot ->
            val archive = BusyboxArchive(manifestSha = "0".repeat(64))
            assertThrows(IllegalStateException::class.java) { archive.stage(managedRoot) }
            assertUnpublished(managedRoot)
        }
    }

    @Test
    fun stage_rejectsContentMismatch_withoutPublishingState() {
        withRoot("rootfs-stage-content-mismatch") { managedRoot ->
            val archive = BusyboxArchive(manifestLink = "/bin/NOT-BUSYBOX")
            assertThrows(IllegalStateException::class.java) { archive.stage(managedRoot) }
            assertUnpublished(managedRoot)
        }
    }

    @Test
    fun stage_cleansPublishedRootWhenManifestPersistenceFails() {
        withRoot("rootfs-stage-persist-failure") { managedRoot ->
            val archive = BusyboxArchive()
            assertThrows(IOException::class.java) {
                BundledRootfsInstaller.stage(
                    managedRoot = managedRoot,
                    expectedRootfsVersion = "3.21.3",
                    expectedArchiveSha = archive.actualSha,
                    expectedManifestAbi = "arm64",
                    expectedBrandProfile = brandProfile,
                    archiveName = archive.name,
                    manifestJson = archive.manifest,
                    sbomJson = sbomJson("busybox"),
                    copyArchive = { target -> target.writeBytes(archive.bytes) },
                    persistManifest = { throw IOException("disk full") },
                )
            }
            assertUnpublished(managedRoot)
        }
    }

    private fun manifestJson(
        archiveName: String,
        archiveBytes: ByteArray,
        immutableFiles: List<ImmutableFixture>,
        executableAllowlist: List<AllowlistFixture>,
        archiveSha256: String = sha256(archiveBytes),
    ): String {
        val packagesJson = """
            [{"name":"busybox","version":"1.0","license":"GPL-2.0-only","architecture":"aarch64","origin":"busybox"}]
        """.trimIndent()
        val allowlistJson = executableAllowlist.joinToString(prefix = "[", postfix = "]", separator = ",") { entry ->
            buildString {
                append("{")
                append(""""path":${jsonQuote(entry.path)},""")
                append(""""sha256":${jsonQuote(entry.sha256)},""")
                append(""""kind":${jsonQuote(entry.kind)}""")
                entry.sizeBytes?.let { append(""","size_bytes":$it""") }
                append("}")
            }
        }
        val immutableJson = immutableFiles.joinToString(prefix = "[", postfix = "]", separator = ",") { entry ->
            """{"path":${jsonQuote(entry.path)},"sha256":${jsonQuote(entry.sha256)},"kind":${jsonQuote(entry.kind)},"size_bytes":${entry.sizeBytes}}"""
        }
        return """
            {
              "schema_version": 2,
              "runtime": "android-proot",
              "platform": "android",
              "abi": "arm64",
              "brand_profile": {"brand_id":"lingxi", "linux_user":"lingxi", "config_dir_name":".lingxi"},
              "rootfs_version": "3.21.3",
              "content_sha256": "${canonicalInventorySha256(immutableFiles)}",
              "sbom_filename": "$sbomFileName",
              "source_pins_filename": "$sourcePinsFileName",
              "archive": {
                "filename": "${jsonEscape(archiveName)}",
                "sha256": "$archiveSha256",
                "size_bytes": ${archiveBytes.size.toLong()}
              },
              "packages": $packagesJson,
              "executable_allowlist": $allowlistJson,
              "immutable_files": $immutableJson,
              "writable_paths": ["/home/lingxi", "/root", "/tmp", "/var/tmp", "/home/lingxi/.lingxi-workspaces"]
            }
        """.trimIndent()
    }

    private fun sbomJson(vararg packageNames: String): String =
        """
            {
              "spdxVersion": "SPDX-2.3",
              "packages": [
                ${packageNames.joinToString(separator = ",") { """{"name":${jsonQuote(it)}}""" }}
              ]
            }
        """.trimIndent()

    private fun immutableFile(path: String, bytes: ByteArray): ImmutableFixture =
        ImmutableFixture(
            path = path,
            sha256 = sha256(bytes),
            kind = "regular-file",
            sizeBytes = bytes.size.toLong(),
        )

    private fun immutableSymlink(path: String, linkTarget: String): ImmutableFixture =
        ImmutableFixture(
            path = path,
            sha256 = sha256(linkTarget.toByteArray(StandardCharsets.UTF_8)),
            kind = "symlink",
            sizeBytes = linkTarget.toByteArray(StandardCharsets.UTF_8).size.toLong(),
        )

    private fun canonicalInventorySha256(entries: List<ImmutableFixture>): String {
        val canonical = entries.joinToString(prefix = "[", postfix = "]", separator = ",") { entry ->
            """{"kind":${jsonQuote(entry.kind)},"path":${jsonQuote(entry.path)},"sha256":${jsonQuote(entry.sha256)},"size_bytes":${entry.sizeBytes}}"""
        }
        return sha256(canonical.toByteArray(StandardCharsets.UTF_8))
    }

    private fun jsonEscape(value: String): String =
        buildString {
            for (ch in value) {
                when (ch) {
                    '\\' -> append("\\\\")
                    '"' -> append("\\\"")
                    '\b' -> append("\\b")
                    '\u000C' -> append("\\f")
                    '\n' -> append("\\n")
                    '\r' -> append("\\r")
                    '\t' -> append("\\t")
                    else ->
                        if (ch.code < 0x20) {
                            append("\\u").append(ch.code.toString(16).padStart(4, '0'))
                        } else {
                            append(ch)
                        }
                }
            }
        }

    private fun jsonQuote(value: String): String = "\"${jsonEscape(value)}\""

    private fun sha256(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(bytes)
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun tarGz(vararg specs: TarSpec): ByteArray {
        val buffer = ByteArrayOutputStream()
        GzipCompressorOutputStream(buffer).use { gz ->
            TarArchiveOutputStream(gz).use { tar ->
                tar.setLongFileMode(TarArchiveOutputStream.LONGFILE_POSIX)
                for (spec in specs) {
                    when {
                        spec.directory -> {
                            val entry = TarArchiveEntry(
                                if (spec.path.endsWith("/")) spec.path else "${spec.path}/",
                            )
                            entry.mode = spec.mode
                            tar.putArchiveEntry(entry)
                            tar.closeArchiveEntry()
                        }
                        spec.symlinkTarget != null -> {
                            val entry = TarArchiveEntry(spec.path, TarArchiveEntry.LF_SYMLINK)
                            entry.mode = spec.mode
                            entry.setLinkName(spec.symlinkTarget)
                            tar.putArchiveEntry(entry)
                            tar.closeArchiveEntry()
                        }
                        else -> {
                            val bytes = checkNotNull(spec.bytes)
                            val entry = TarArchiveEntry(spec.path)
                            entry.mode = spec.mode
                            entry.size = bytes.size.toLong()
                            tar.putArchiveEntry(entry)
                            tar.write(bytes)
                            tar.closeArchiveEntry()
                        }
                    }
                }
            }
        }
        return buffer.toByteArray()
    }

    private data class TarSpec(
        val path: String,
        val bytes: ByteArray? = null,
        val mode: Int = 420,
        val symlinkTarget: String? = null,
        val directory: Boolean = false,
    ) {
        companion object {
            fun file(path: String, bytes: ByteArray, mode: Int) =
                TarSpec(path = path, bytes = bytes, mode = mode)

            fun symlink(path: String, linkTarget: String) =
                TarSpec(path = path, mode = 511, symlinkTarget = linkTarget)
        }
    }
}
