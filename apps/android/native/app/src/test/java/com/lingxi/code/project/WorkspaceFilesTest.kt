package com.lingxi.code.project

import com.lingxi.code.R
import kotlinx.coroutines.*
import org.junit.*
import org.junit.Assert.*
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files

class WorkspaceFilesTest {
    @get:Rule val temporary = TemporaryFolder()
    private fun repo() = WorkspaceDirectoryRepository(temporary.root, "/home/brand", "/home/brand/work", "/home/brand/work/projects", File(temporary.root, ".config"), listOf("/home/brand/work", "/home/brand/work/projects"))
    private fun write(path: String, value: String) = File(temporary.root, path).apply { parentFile!!.mkdirs(); writeText(value) }
    @Test fun recursiveSearchSkipsLinksAndSortsNaturally() = runBlocking {
        val repo = repo()
        write("file10.txt", "ten"); write("file2.txt", "two"); write(".hidden", "secret"); write("sub/needle.txt", "find")
        Files.createSymbolicLink(File(temporary.root, "loop").toPath(), temporary.root.toPath())
        val result = repo.files("/home/brand", false, "needle", true)
        assertEquals(listOf("/home/brand/sub/needle.txt"), result.map { it.path })
        val sorted = sortedFiles(repo.files("/home/brand", false, "", false), FileSort.Name)
        assertEquals(listOf("file2.txt", "file10.txt"), sorted.filter { !it.directory }.map { it.name })
        assertEquals(3L, sorted.first { it.name == "file2.txt" }.bytes)
        assertFalse(sorted.any { it.name == ".hidden" })
    }
    @Test fun unsortedListingPreservesPickerMetadataAndPresentationSorts() = runBlocking {
        val repo = repo()
        write("sub/file2.txt", "inside"); write("file10.txt", "longer"); write("file2.txt", "two")
        write(".hidden/file2.txt", "hidden")
        val outside = Files.createTempDirectory("workspace-files-outside").toFile()
        try {
            File(outside, "file2.txt").writeText("outside")
            Files.createSymbolicLink(File(temporary.root, "shortcut").toPath(), outside.toPath())
            Files.createSymbolicLink(File(temporary.root, "linked-file").toPath(), File(temporary.root, "file2.txt").toPath())
            val expected = repo.entries("/home/brand", false).map { file ->
                val attrs = Files.readAttributes(file.toPath(), java.nio.file.attribute.BasicFileAttributes::class.java, java.nio.file.LinkOption.NOFOLLOW_LINKS)
                WorkspaceFileEntry(repo.guest(file), file.name, file.isDirectory, attrs.isSymbolicLink,
                    if (attrs.isRegularFile) attrs.size() else 0L, attrs.lastModifiedTime().toMillis())
            }
            val actual = repo.files("/home/brand", false, "", false)
            FileSort.entries.forEach { sort -> assertEquals(sortedFiles(expected, sort), sortedFiles(actual, sort)) }
            assertTrue(actual.single { it.name == "shortcut" }.let { it.directory && it.symbolicLink && it.bytes == 0L })
            assertTrue(actual.single { it.name == "linked-file" }.let { !it.directory && it.symbolicLink && it.bytes == 0L })
            assertEquals(listOf("/home/brand/file2.txt", "/home/brand/sub/file2.txt"),
                sortedFiles(repo.files("/home/brand", false, "file2", true), FileSort.Name).map { it.path })
        } finally { outside.deleteRecursively() }
    }
    @Test fun naturalSortKeepsNumericCaseAndOriginalNameTieBreaksAcrossSorts() {
        val names = listOf("x0.txt", "x00.txt", "X2.txt", "x02.txt", "x2.txt", "x10.txt",
            "x" + "9".repeat(100) + ".txt", "x1" + "0".repeat(100) + ".txt")
        val rows = names.map { WorkspaceFileEntry("/$it", it, false, false, 1, 2) } +
            WorkspaceFileEntry("/z", "z", true, false, 0, 0)
        for (sort in FileSort.entries) {
            assertEquals(listOf("z") + names, sortedFiles(rows.reversed(), sort).map { it.name })
        }
    }
    @Test fun equalNamesSortByPathRegardlessOfEnumerationOrder() {
        val rows = listOf("/home/brand/z/same.txt", "/home/brand/a/same.txt", "/home/brand/same.txt")
            .map { WorkspaceFileEntry(it, "same.txt", false, false, 5, 10) }
        FileSort.entries.forEach { sort ->
            val expected = rows.map { it.path }.sorted()
            assertEquals(expected, sortedFiles(rows, sort).map { it.path })
            assertEquals(expected, sortedFiles(rows.reversed(), sort).map { it.path })
        }
    }
    @Test fun conflictsPartialFailuresAndSelfDestination() = runBlocking {
        val repo = repo()
        write("note.txt", "source"); write("target/note.txt", "keep")
        val failures = repo.transferFiles(listOf("/home/brand/missing", "/home/brand/note.txt"), "/home/brand/target", false, FileConflict.KeepBoth, emptyList()) {}
        assertEquals(1, failures.size)
        assertEquals("keep", File(temporary.root, "target/note.txt").readText())
        assertEquals("source", File(temporary.root, "target/note (2).txt").readText())
        repo.transferFiles(listOf("/home/brand/note.txt"), "/home/brand/target", false, FileConflict.Skip, emptyList()) {}
        assertFalse(File(temporary.root, "target/note (3).txt").exists())
        assertEquals(1, repo.transferFiles(listOf("/home/brand/target"), "/home/brand/target", true, FileConflict.KeepBoth, emptyList()) {}.size)
    }
    @Test fun fileRenameAndFolderMoveUpdateLocations() = runBlocking {
        val repo = repo()
        write("source/note.txt", "hello"); File(temporary.root, "target").mkdir()
        repo.save("/home/brand/source", "Custom")
        repo.rename("/home/brand/source/note.txt", "renamed.txt", listOf("/home/brand/source"))
        assertTrue(repo.transferFiles(listOf("/home/brand/source"), "/home/brand/target", true, FileConflict.KeepBoth, emptyList()) {}.isEmpty())
        assertEquals("/home/brand/target/source", repo.locations().single().path)
        assertEquals("Custom", repo.locations().single().name)
        assertTrue(File(temporary.root, "target/source/renamed.txt").exists())
    }
    @Test fun snapshotsAreIndependentAndTextReadHasAnExplicitLimit() = runBlocking {
        val repo = repo()
        val original = write("note.txt", "original")
        val cache = File(temporary.root, "preview-cache")
        val snapshot = repo.snapshot("/home/brand/note.txt", cache)
        original.writeText("changed")
        assertEquals("original", snapshot.textPreview())
        snapshot.close(); assertFalse(snapshot.directory.exists())
        File(temporary.root, "large.txt").writeBytes(ByteArray(2 * 1024 * 1024 + 1) { 65 })
        repo.snapshot("/home/brand/large.txt", cache).use { large ->
            try { large.textPreview(); fail("Expected explicit limit") }
            catch (error: WorkspaceDirectoryException) { assertEquals(R.string.files_large_text, error.messageResource) }
        }
    }
    @Test fun snapshotRetainsBackingFilesUntilEveryReaderHasFinished() = runBlocking {
        write("note.txt", "original")
        val snapshot = repo().snapshot("/home/brand/note.txt", File(temporary.root, "preview-cache"))
        val first = snapshot.retain(); val second = snapshot.retain()
        snapshot.close(); snapshot.close()
        assertTrue(snapshot.file.exists())
        first.close(); first.close()
        assertTrue(snapshot.file.exists())
        assertThrows(IllegalStateException::class.java) { snapshot.retain() }
        second.close()
        assertFalse(snapshot.directory.exists())
    }
    @Test fun cancelAndSymlinkFailureLeaveNoStagingArtifacts() = runBlocking {
        val repo = repo()
        write("source/note.txt", "hello"); File(temporary.root, "target").mkdir()
        Files.createSymbolicLink(File(temporary.root, "source/link").toPath(), temporary.root.toPath())
        assertEquals(1, repo.transferFiles(listOf("/home/brand/source"), "/home/brand/target", false, FileConflict.KeepBoth, emptyList()) {}.size)
        assertTrue(File(temporary.root, "target").listFiles()!!.isEmpty())
        val cancelled = launch(start = CoroutineStart.LAZY) { repo.files("/home/brand", true, "note", true); fail("Cancelled search must not execute") }
        cancelled.cancel(); cancelled.join()
    }
    @Test fun batchCancellationPreservesCompletedFiles() = runBlocking {
        val repo = repo(); write("first.txt", "one"); write("second.txt", "two"); File(temporary.root, "target").mkdir()
        val operation = async {
            repo.transferFiles(listOf("/home/brand/first.txt", "/home/brand/second.txt"), "/home/brand/target", false, FileConflict.KeepBoth, emptyList()) { progress ->
                if (progress.completed == 1) currentCoroutineContext().cancel()
            }
        }
        try { operation.await(); fail("Expected cancellation") } catch (_: CancellationException) { }
        assertTrue(File(temporary.root, "target/first.txt").exists())
        assertFalse(File(temporary.root, "target/second.txt").exists())
        assertTrue(File(temporary.root, "target").listFiles()!!.none { it.name.startsWith(".lingxi-copy-") })
    }
    @Test fun deleteFilePreservesItsProtectedParent() = runBlocking {
        val repo = repo(); write("note.txt", "hello")
        assertTrue(repo.deleteFiles(listOf("/home/brand/note.txt"), listOf("/home/brand")) {}.isEmpty())
        assertFalse(File(temporary.root, "note.txt").exists())
        assertTrue(temporary.root.isDirectory)
    }
}
