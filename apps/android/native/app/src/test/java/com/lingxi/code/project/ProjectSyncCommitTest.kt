package com.lingxi.code.project

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.nio.file.Files
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ProjectSyncCommitTest {
    @get:Rule val folder = TemporaryFolder()

    private fun hash(text: String): String =
        MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

    private class Documents : SafDocumentBackend<String> {
        val contents = mutableMapOf("notes" to "old")
        var onRename: (String, String) -> String = { _, name -> name }
        override fun findDocument(parentUri: String, displayName: String) = displayName.takeIf { it in contents }
        override fun createDocument(parentUri: String, mimeType: String, displayName: String): String {
            check(contents.putIfAbsent(displayName, "") == null)
            return displayName
        }
        override fun openInput(uri: String) = contents.getValue(uri).byteInputStream()
        override fun openOutput(uri: String): OutputStream = object : ByteArrayOutputStream() {
            override fun close() { contents[uri] = toString("UTF-8") }
        }
        override fun renameDocument(uri: String, displayName: String): String {
            val name = onRename(uri, displayName)
            check(name !in contents)
            contents[name] = contents.remove(uri)!!
            return name
        }
        override fun deleteDocument(uri: String) { contents.remove(uri) }
    }

    private fun export(documents: Documents, existing: Boolean = true, mutate: () -> Unit = {}) = runBlocking {
        commitExternalDocument(documents, "root", "notes".takeIf { existing }, "notes", "text/plain",
            hash("replacement"), hash("old").takeIf { existing }) {
            mutate()
            "replacement".byteInputStream()
        }
    }

    @Test fun externalEditWhileStagingRestoresActualOriginal() {
        val documents = Documents()
        assertThrows(SyncTargetChanged::class.java) { export(documents) { documents.contents["notes"] = "new" } }
        assertEquals(mapOf("notes" to "new"), documents.contents)
    }

    @Test fun externalCreateAndDeleteDuringStagingAreNotOverwritten() {
        val documents = Documents()
        assertThrows(SyncTargetChanged::class.java) { export(documents) { documents.contents.remove("notes") } }
        assertTrue(documents.contents.isEmpty())
        assertThrows(SyncTargetChanged::class.java) { export(documents, false) { documents.contents["notes"] = "new" } }
        assertEquals(mapOf("notes" to "new"), documents.contents)
    }

    @Test fun providerAutoRenameCannotBeReportedAsSuccess() {
        val documents = Documents()
        documents.onRename = { old, name -> if (old.contains("__lingxi_temp__")) "notes (1)" else name }
        assertThrows(SyncTargetChanged::class.java) { export(documents) }
        assertEquals("old", documents.contents["notes"])
    }

    @Test fun failedCommitAndRestorePreserveOriginalBackup() {
        val documents = Documents()
        documents.onRename = { _, name -> if (name == "notes") throw IOException("unavailable") else name }
        assertThrows(IOException::class.java) { export(documents) }
        assertEquals("old", documents.contents.values.single())
        assertTrue(isLingxiSyncArtifact(documents.contents.keys.single()))
    }

    @Test fun externalWriterDuringFinalRenameRetainsModifiedBackup() {
        val docs = Documents()
        docs.onRename = { _, name ->
            if (name == "notes") docs.contents[docs.contents.keys.single { it.contains("__lingxi_backup__") }] = "latest"
            name
        }
        assertThrows(SyncTargetChanged::class.java) { export(docs) }
        assertTrue("latest" in docs.contents.values)
    }

    @Test fun newExternalTargetUsesExclusiveCreationWithoutRename() {
        val docs = Documents()
        docs.contents.clear()
        docs.onRename = { _, _ -> error("new files must not use an overwriting rename") }
        export(docs, existing = false)
        assertEquals(mapOf("notes" to "replacement"), docs.contents)
    }

    @Test fun normalExportReplacesAndCleansOnlyItsOwnFiles() {
        val docs = Documents()
        val suffix = UUID.randomUUID()
        val other = mapOf("notes.__lingxi_temp__$suffix" to "other writer",
            "notes.__lingxi_backup__$suffix" to "user backup", "notes.__lingxi_temp__1-1-1-1-1" to "short")
        docs.contents.putAll(other)
        export(docs)
        assertEquals(other + ("notes" to "replacement"), docs.contents)
        assertTrue(isLingxiSyncArtifact("notes.__lingxi_temp__$suffix"))
        assertFalse(isLingxiSyncArtifact("notes.__lingxi_temp__1-1-1-1-1"))
        assertFalse(isLingxiSyncArtifact("notes.__lingxi_backup__1-1-1-1-1"))
    }

    @Test fun concurrentExportLeavesAnotherTransactionsStagingDocumentAlone() {
        val docs = Documents()
        assertThrows(SyncTargetChanged::class.java) {
            export(docs) {
                val active = docs.contents.keys.single(::isLingxiSyncArtifact)
                export(docs)
                assertTrue(active in docs.contents)
            }
        }
        assertEquals(mapOf("notes" to "replacement"), docs.contents)
    }

    @Test fun matchingTransactionNameWithAnotherDocumentIdIsNeverDeleted() = runBlocking {
        val docs = Documents()
        var replaced = false
        val backend = object : SafDocumentBackend<String> by docs {
            override fun findDocument(parentUri: String, displayName: String): String? =
                if (replaced && isLingxiSyncArtifact(displayName)) "new-owner" else docs.findDocument(parentUri, displayName)
        }
        val failure = runCatching {
            commitExternalDocument(backend, "root", "notes", "notes", "text/plain", hash("replacement"), hash("old")) {
                replaced = true
                throw IOException("writer closed")
            }
        }
        assertTrue(failure.exceptionOrNull() is IOException)
        assertEquals("old", docs.contents["notes"])
        assertEquals(1, docs.contents.keys.count(::isLingxiSyncArtifact))
    }

    private fun import(target: File, expected: String?) = runBlocking {
        val staged = File(target.parentFile, "temp").also { it.writeText("external") }
        commitInternalDocument(target.parentFile!!, staged, target, expected?.let(::hash))
    }

    @Test fun localChangedAndDeletedFilesWinDuringImport() {
        val target = File(folder.root.canonicalFile, "notes").also { it.writeText("edited") }
        assertThrows(SyncTargetChanged::class.java) { import(target, "old") }
        assertEquals("edited", target.readText())
        assertTrue(target.delete())
        assertThrows(SyncTargetChanged::class.java) { import(target, "old") }
        assertFalse(target.exists())
    }

    @Test fun newLocalFileIsNotReplacedAndUnchangedImportSucceeds() {
        val target = File(folder.root.canonicalFile, "notes").also { it.writeText("new") }
        assertThrows(SyncTargetChanged::class.java) { import(target, null) }
        assertEquals("new", target.readText())
        import(target, "new")
        assertEquals("external", target.readText())
        assertTrue(target.delete())
        import(target, null)
        assertEquals("external", target.readText())
    }

    @Test fun recoveryNeverOverwritesNewerOccupantOrDiscardsUnknownBackup() {
        val root = folder.root.canonicalFile
        val backup = File(root, "notes.__lingxi_backup__${UUID.randomUUID()}").apply { writeText("original") }
        val target = File(root, "notes").apply { writeText("new") }
        recoverInternalTransactions(root, root, root.listFiles()!!.map { it.toPath() }.toMutableList(), ".atlas")
        assertEquals("original", backup.readText())
        assertEquals("new", target.readText())
        Files.delete(target.toPath())
        recoverInternalTransactions(root, root, root.listFiles()!!.map { it.toPath() }.toMutableList(), ".atlas")
        assertEquals("original", target.readText())
        assertFalse(backup.exists())
    }

    @Test fun confirmationIsBoundToBothVersionsBaselineProjectAndPath() {
        val before = ProjectSyncConflict("p", "first", "mine", "theirs", "base")
        for ((choice, direction, copy) in listOf(
            Triple(ConflictResolution.KeepInternal, ProjectSyncDirection.InternalToExternal, ProjectSyncAction.CopyInternal),
            Triple(ConflictResolution.KeepExternal, ProjectSyncDirection.ExternalToInternal, ProjectSyncAction.CopyExternal),
        )) {
            assertEquals(copy, reviewedSyncAction(direction, choice, before, before))
            for (next in listOf(before.copy(internalSha256 = "new"), before.copy(externalSha256 = "new"),
                before.copy(projectId = "other"), before.copy(baselineSha256 = "new"), before.copy(relativePath = "second"))) {
                assertEquals(ProjectSyncAction.Conflict, reviewedSyncAction(direction, choice, before, next))
            }
            assertEquals(ProjectSyncAction.Conflict, reviewedSyncAction(direction, choice, null, before.copy(relativePath = "second")))
        }
    }

    @Test fun recoverySkipsSchedulerOwnershipAndRestoresOrdinaryFilesInTheSameScan() {
        val root = folder.root.canonicalFile
        val brand = File(root, ".atlas").apply { mkdir() }
        val suffix = ".__lingxi_backup__${UUID.randomUUID()}"
        val owner = File(brand, "scheduled_tasks.lock$suffix").apply { writeText("owner") }
        File(brand, "notes$suffix").writeText("recover")
        val entries = brand.listFiles()!!.map { it.toPath() }.toMutableList()
        recoverInternalTransactions(root, brand, entries, ".atlas")
        assertTrue(owner.exists())
        assertFalse(File(brand, "scheduled_tasks.lock").exists())
        assertTrue(File(brand, "notes").toPath() in entries)
        assertEquals("recover", File(brand, "notes").readText())
    }

    @Test fun cancelledStagingNeverReplacesOriginal() {
        val docs = Documents()
        assertThrows(kotlinx.coroutines.CancellationException::class.java) {
            export(docs) { throw kotlinx.coroutines.CancellationException("stop") }
        }
        assertEquals(mapOf("notes" to "old"), docs.contents)
    }
}
