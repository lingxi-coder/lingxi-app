package com.lingxi.code.project

import android.content.ContentResolver
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.channels.Channels
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.FileAlreadyExistsException
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.util.UUID

private const val SYNC_TEMP_MARKER = ".__lingxi_temp__"
private const val SYNC_BACKUP_MARKER = ".__lingxi_backup__"
private const val MAX_SYNC_ENTRIES = 50_000
private const val MAX_SYNC_FILE_BYTES = 2L * 1024 * 1024 * 1024
private const val MAX_SYNC_TOTAL_BYTES = 8L * 1024 * 1024 * 1024
private const val MIN_FREE_SPACE_BYTES = 64L * 1024 * 1024

data class ProjectSyncResult(
    val project: ProjectSnapshot,
    val conflicts: List<ProjectSyncConflict>,
    val copiedFiles: Int,
    val skippedFiles: Int,
)

internal enum class ProjectSyncDirection {
    ExternalToInternal,
    InternalToExternal,
}

internal enum class ProjectSyncAction {
    Conflict,
    CopyExternal,
    CopyInternal,
    UpdateBaseline,
    Skip,
}

/**
 * Resolve one path without allowing a whole-sync conflict choice to overwrite
 * unrelated one-sided edits. A KeepExternal/KeepInternal choice only applies
 * when this exact path is an actual two-sided conflict.
 */
internal fun decideProjectSyncAction(
    direction: ProjectSyncDirection,
    resolution: ConflictResolution?,
    baselineSha256: String?,
    externalSha256: String?,
    internalSha256: String?,
): ProjectSyncAction {
    val externalChanged = externalSha256 != baselineSha256
    val internalChanged = internalSha256 != baselineSha256
    val conflict =
        externalSha256 != null &&
            internalSha256 != null &&
            externalChanged &&
            internalChanged &&
            externalSha256 != internalSha256

    if (conflict) {
        return when {
            resolution == null -> ProjectSyncAction.Conflict
            direction == ProjectSyncDirection.ExternalToInternal &&
                resolution == ConflictResolution.KeepExternal -> ProjectSyncAction.CopyExternal
            direction == ProjectSyncDirection.InternalToExternal &&
                resolution == ConflictResolution.KeepInternal -> ProjectSyncAction.CopyInternal
            else -> ProjectSyncAction.Skip
        }
    }

    if (externalSha256 != null && externalSha256 == internalSha256) {
        return ProjectSyncAction.UpdateBaseline
    }

    return when (direction) {
        ProjectSyncDirection.ExternalToInternal -> when {
            externalSha256 == null -> ProjectSyncAction.Skip
            externalChanged && !internalChanged -> ProjectSyncAction.CopyExternal
            internalSha256 == null && baselineSha256 == null -> ProjectSyncAction.CopyExternal
            else -> ProjectSyncAction.Skip
        }

        ProjectSyncDirection.InternalToExternal -> when {
            internalSha256 == null -> ProjectSyncAction.Skip
            internalChanged && !externalChanged -> ProjectSyncAction.CopyInternal
            externalSha256 == null && baselineSha256 == null -> ProjectSyncAction.CopyInternal
            else -> ProjectSyncAction.Skip
        }
    }
}

/** A confirmation authorizes only the exact versions shown by the dialog. */
internal fun reviewedSyncAction(
    direction: ProjectSyncDirection,
    resolution: ConflictResolution?,
    reviewed: ProjectSyncConflict?,
    current: ProjectSyncConflict,
): ProjectSyncAction {
    val confirmed = resolution != null && current == reviewed
    val action = decideProjectSyncAction(
        direction, resolution.takeIf { confirmed }, current.baselineSha256,
        current.externalSha256, current.internalSha256,
    )
    if (resolution == null || confirmed) return action
    if (reviewed != null && current.externalSha256 != current.internalSha256) return ProjectSyncAction.Conflict
    // Choosing a side is not a request to sync other, one-sided changes in that direction.
    return if (action == ProjectSyncAction.CopyInternal || action == ProjectSyncAction.CopyExternal) {
        ProjectSyncAction.Skip
    } else action
}

internal fun persistedPermissionAllows(
    direction: ProjectSyncDirection,
    read: Boolean,
    write: Boolean,
): Boolean = read && (direction == ProjectSyncDirection.ExternalToInternal || write)

internal fun isLingxiSyncArtifact(name: String): Boolean =
    syncArtifactOriginalName(name, SYNC_TEMP_MARKER) != null ||
        syncArtifactOriginalName(name, SYNC_BACKUP_MARKER) != null

/** These are local owner evidence and its SDK lock, never workspace content. */
internal fun isLocalSchedulerOwnerState(relativePath: String, configDirName: String): Boolean =
    relativePath == "$configDirName/scheduled_owner_reservations.jsonl" ||
        relativePath == "$configDirName/scheduled_tasks.lock"

private fun syncArtifactOriginalName(name: String, marker: String): String? {
    val markerIndex = name.lastIndexOf(marker)
    if (markerIndex <= 0) return null
    val originalName = name.substring(0, markerIndex)
    val transactionId = name.substring(markerIndex + marker.length)
    if (!isSafeSegment(originalName)) return null
    // UUID.fromString alone accepts abbreviated components on some runtimes.
    if (transactionId.length != 36) return null
    return originalName.takeIf {
        runCatching { UUID.fromString(transactionId).toString() }.getOrNull() == transactionId
    }
}

internal class SyncTargetChanged(val observedHash: String? = null) : Exception("Sync target changed")

internal interface SafDocumentBackend<U : Any> {
    /** Return the unique, exact file name, refusing ambiguous or directory matches. */
    fun findDocument(parentUri: U, displayName: String): U?
    fun createDocument(parentUri: U, mimeType: String, displayName: String): U
    fun openInput(uri: U): InputStream
    fun openOutput(uri: U): OutputStream
    fun renameDocument(uri: U, displayName: String): U
    fun deleteDocument(uri: U)
}

/**
 * Write and verify a sibling document before swapping it into place. Providers
 * that cannot rename documents fail closed; the existing user document remains
 * available. Only this operation has the document IDs that authorize cleanup.
 * A later scan cannot infer ownership from names in a shared directory.
 */
internal suspend fun <U : Any> commitExternalDocument(
    backend: SafDocumentBackend<U>,
    parentUri: U,
    targetUri: U?,
    displayName: String,
    mimeType: String,
    expectedSha256: String,
    expectedTargetSha256: String?,
    source: () -> InputStream,
) {
    require((targetUri == null) == (expectedTargetSha256 == null))
    val transactionId = UUID.randomUUID()
    val tempName = "$displayName$SYNC_TEMP_MARKER$transactionId"
    val backupName = "$displayName$SYNC_BACKUP_MARKER$transactionId"
    if (backend.findDocument(parentUri, tempName) != null) throw SyncTargetChanged()
    val temp = backend.createDocument(parentUri, mimeType, tempName)
    var backup: U? = null
    var installed = false

    fun requireName(name: String, expected: U?) {
        if (backend.findDocument(parentUri, name) != expected) throw SyncTargetChanged()
    }
    suspend fun verifyBackup(uri: U) {
        requireName(backupName, uri)
        val hash = backend.openInput(uri).use { sha256(it) }.sha256
        if (hash != expectedTargetSha256) throw SyncTargetChanged(hash)
    }
    try {
        requireName(tempName, temp)
        source().use { input -> backend.openOutput(temp).use { copyCancellable(input, it) } }
        val verified = backend.openInput(temp).use { sha256(it) }
        check(verified.sha256 == expectedSha256) {
            "external provider changed data while writing $displayName"
        }
        currentCoroutineContext().ensureActive()
        requireName(displayName, targetUri)
        if (targetUri == null) {
            // SAF has no conditional rename. Ask for a fresh document rather than
            // allowing rename to replace a name acquired by a concurrent writer.
            val created = backend.createDocument(parentUri, mimeType, displayName)
            requireName(displayName, created)
            if (backend.openInput(created).use { it.read() != -1 }) throw SyncTargetChanged()
            backend.openInput(temp).use { input ->
                backend.openOutput(created).use { output -> copyCancellable(input, output) }
            }
            requireName(displayName, created)
            val hash = backend.openInput(created).use { sha256(it) }.sha256
            if (hash != expectedSha256) throw SyncTargetChanged(hash)
            // The finally block removes only our verified staging name. An
            // interrupted destination remains available for conflict review.
            return
        }
        // The provider may change the document ID during rename. Verify what actually moved.
        requireName(backupName, null)
        requireName(displayName, targetUri)
        backup = backend.renameDocument(targetUri, backupName)
        verifyBackup(backup)
        requireName(tempName, temp)
        requireName(displayName, null)
        val result = backend.renameDocument(temp, displayName)
        requireName(displayName, result)
        installed = true
        // An open writer can still modify the old document during the final rename.
        verifyBackup(backup)
        requireName(displayName, result)
        requireName(backupName, backup)
        backend.deleteDocument(backup)
    } finally {
        if (!installed) {
            // Never overwrite a newer occupant to roll back. Uncertain backups survive recovery.
            backup?.let { old ->
                runCatching {
                    requireName(backupName, old)
                    requireName(displayName, null)
                    backend.renameDocument(old, displayName)
                }
            }
            runCatching {
                requireName(tempName, temp)
                backend.deleteDocument(temp)
            }
        }
    }
}

internal class SafProjectSynchronizer(
    context: Context,
    private val repository: ProjectRepository,
    private val configDirName: String,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val appContext = context.applicationContext
    private val resolver: ContentResolver = appContext.contentResolver
    private val documentBackend: SafDocumentBackend<Uri> = ContentResolverSafDocumentBackend(resolver)

    suspend fun importInitial(projectId: String): ProjectSyncResult =
        synchronize(projectId, ProjectSyncDirection.ExternalToInternal, resolution = null)

    suspend fun reimport(projectId: String): ProjectSyncResult =
        synchronize(projectId, ProjectSyncDirection.ExternalToInternal, resolution = null)

    suspend fun export(projectId: String): ProjectSyncResult =
        synchronize(projectId, ProjectSyncDirection.InternalToExternal, resolution = null)

    suspend fun resolve(
        projectId: String,
        resolution: ConflictResolution,
        reviewed: List<ProjectSyncConflict>,
    ): ProjectSyncResult = synchronize(
        projectId = projectId,
        direction = when (resolution) {
            ConflictResolution.KeepInternal -> ProjectSyncDirection.InternalToExternal
            ConflictResolution.KeepExternal -> ProjectSyncDirection.ExternalToInternal
        },
        resolution = resolution,
        reviewed = reviewed,
    )

    private suspend fun synchronize(
        projectId: String,
        direction: ProjectSyncDirection,
        resolution: ConflictResolution?,
        reviewed: List<ProjectSyncConflict> = emptyList(),
    ): ProjectSyncResult = withContext(Dispatchers.IO) {
        val confirmations = reviewed.filter { it.projectId == projectId }.associateBy { it.relativePath }
        val snapshot = repository.project(projectId)
        require(snapshot.record.storageKind == ProjectStorageKind.SafMirror) {
            "internal projects do not have an external directory"
        }
        val treeUri = snapshot.record.sourceTreeUri?.let(Uri::parse)
            ?: throw IllegalStateException("project is missing its SAF tree URI")
        if (!hasPersistedPermission(treeUri, direction)) {
            val lost = repository.updateProject(
                snapshot.record.copy(syncState = ProjectSyncState.AuthorizationLost),
            )
            return@withContext ProjectSyncResult(lost, emptyList(), 0, 0)
        }

        repository.updateProject(snapshot.record.copy(syncState = ProjectSyncState.Syncing))
        try {
            val scan = scanExternal(treeUri)
            val external = scan.files
            val internal = scanInternal(snapshot.sourceWorkspace.hostDirectory)
            val baseline = repository.readBaseline(projectId)
            if (direction == ProjectSyncDirection.InternalToExternal) {
                // Do not silently recreate a missing original over an interrupted swap.
                scan.missingOriginal(internal.keys, baseline.files.keys)?.let { backup ->
                    error(com.lingxi.code.theme.LocaleWrapper.getString(
                        appContext, com.lingxi.code.R.string.project_sync_review_backup, backup,
                    ))
                }
            }
            val conflicts = mutableListOf<ProjectSyncConflict>()
            val nextBaseline = baseline.files.toMutableMap()
            var copied = 0
            var skipped = 0
            val allPaths = (external.keys + internal.keys).toSortedSet()

            for (path in allPaths) {
                currentCoroutineContext().ensureActive()
                val externalFile = external[path]
                val internalFile = internal[path]
                val baseHash = baseline.files[path]?.sha256
                val version = ProjectSyncConflict(projectId, path, internalFile?.sha256, externalFile?.sha256, baseHash)
                when (val action = reviewedSyncAction(direction, resolution, confirmations[path], version)) {
                    ProjectSyncAction.Conflict -> {
                        conflicts += version
                        skipped++
                    }

                    ProjectSyncAction.CopyExternal, ProjectSyncAction.CopyInternal -> {
                        try {
                            if (action == ProjectSyncAction.CopyExternal) {
                                val source = checkNotNull(externalFile)
                                copyExternalToInternal(source, snapshot.sourceWorkspace.hostDirectory, path, internalFile)
                                nextBaseline[path] = ProjectSyncFile(path, source.sha256, source.sizeBytes)
                            } else {
                                val source = checkNotNull(internalFile)
                                writeExternal(treeUri, path, source, snapshot.sourceWorkspace.hostDirectory, externalFile)
                                nextBaseline[path] = ProjectSyncFile(path, source.sha256, source.sizeBytes)
                            }
                            copied++
                        } catch (changed: SyncTargetChanged) {
                            conflicts += if (action == ProjectSyncAction.CopyExternal) {
                                version.copy(internalSha256 = changed.observedHash)
                            } else {
                                version.copy(externalSha256 = changed.observedHash)
                            }
                            skipped++
                        }
                    }

                    ProjectSyncAction.UpdateBaseline -> {
                        val hash = checkNotNull(externalFile?.sha256 ?: internalFile?.sha256)
                        val size = externalFile?.sizeBytes ?: checkNotNull(internalFile).sizeBytes
                        nextBaseline[path] = ProjectSyncFile(path, hash, size)
                    }

                    ProjectSyncAction.Skip -> skipped++
                }
            }

            repository.writeBaseline(projectId, ProjectSyncBaseline(nextBaseline))
            val current = repository.project(projectId)
            val state = when {
                conflicts.isNotEmpty() -> ProjectSyncState.Conflict
                skipped > 0 -> ProjectSyncState.ChangesPending
                else -> ProjectSyncState.Synced
            }
            val updated = repository.updateProject(
                current.record.copy(
                    lastSyncAtEpochMillis = now(),
                    syncState = state,
                ),
            )
            ProjectSyncResult(updated, conflicts, copied, skipped)
        } catch (t: Throwable) {
            val syncState = if (t is CancellationException) {
                ProjectSyncState.ChangesPending
            } else {
                ProjectSyncState.Error
            }
            withContext(NonCancellable) {
                val current = repository.project(projectId)
                repository.updateProject(current.record.copy(syncState = syncState))
            }
            throw t
        }
    }

    private fun hasPersistedPermission(
        treeUri: Uri,
        direction: ProjectSyncDirection,
    ): Boolean {
        val permission = resolver.persistedUriPermissions.firstOrNull { it.uri == treeUri }
            ?: return false
        return persistedPermissionAllows(
            direction = direction,
            read = permission.isReadPermission,
            write = permission.isWritePermission,
        )
    }

    // Scanning a SAF tree is read-only. A sibling can belong to another writer,
    // including one between its backup and install renames right now.
    internal class ExternalScan {
        val files = linkedMapOf<String, ExternalFile>()
        val backups = linkedMapOf<String, String>()

        fun missingOriginal(local: Set<String>, baseline: Set<String>): String? =
            backups.entries.firstOrNull { (path, _) ->
                path !in files && (path in local || path in baseline)
            }?.value
    }

    internal suspend fun scanExternal(treeUri: Uri): ExternalScan {
        val rootId = DocumentsContract.getTreeDocumentId(treeUri)
        val rootUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootId)
        val scan = ExternalScan()
        scanExternalDirectory(
            treeUri = treeUri,
            directoryUri = rootUri,
            prefix = "",
            scan = scan,
            visitedDocumentIds = mutableSetOf(),
            depth = 0,
            budget = SyncBudget(),
        )
        return scan
    }

    private suspend fun scanExternalDirectory(
        treeUri: Uri,
        directoryUri: Uri,
        prefix: String,
        scan: ExternalScan,
        visitedDocumentIds: MutableSet<String>,
        depth: Int,
        budget: SyncBudget,
    ) {
        currentCoroutineContext().ensureActive()
        require(depth <= 64) { "external directory nesting exceeds the supported limit" }
        val parentId = DocumentsContract.getDocumentId(directoryUri)
        if (!visitedDocumentIds.add(parentId)) return
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
        for (child in queryChildren(childrenUri)) {
            currentCoroutineContext().ensureActive()
            budget.includeEntry()
            val safeName = child.displayName.takeIf(::isSafeSegment) ?: continue
            val path = if (prefix.isEmpty()) safeName else "$prefix/$safeName"
            if (syncArtifactOriginalName(safeName, SYNC_TEMP_MARKER) != null) continue
            val original = syncArtifactOriginalName(safeName, SYNC_BACKUP_MARKER)
            if (original != null) {
                val target = if (prefix.isEmpty()) original else "$prefix/$original"
                if (child.mimeType != DocumentsContract.Document.MIME_TYPE_DIR &&
                    isSafeRelativePath(target) && !isLocalSchedulerOwnerState(target, configDirName)) {
                    scan.backups.putIfAbsent(target, path)
                }
                continue
            }
            if (!isSafeRelativePath(path)) continue
            if (isLocalSchedulerOwnerState(path, configDirName)) continue
            val uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, child.documentId)
            if (child.mimeType == DocumentsContract.Document.MIME_TYPE_DIR) {
                scanExternalDirectory(
                    treeUri = treeUri,
                    directoryUri = uri,
                    prefix = path,
                    scan = scan,
                    visitedDocumentIds = visitedDocumentIds,
                    depth = depth + 1,
                    budget = budget,
                )
            } else {
                val hashed = resolver.openInputStream(uri)?.use { sha256(it) }
                    ?: throw IllegalStateException("cannot read external file: $path")
                budget.includeFile(hashed.sizeBytes)
                scan.files[path] = ExternalFile(uri, hashed.sha256, hashed.sizeBytes)
            }
        }
    }

    private fun queryChildren(childrenUri: Uri): List<DocumentRow> {
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        val cursor = resolver.query(childrenUri, projection, null, null, null)
            ?: throw IllegalStateException("cannot query external directory")
        return cursor.use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    add(
                        DocumentRow(
                            documentId = rows.string(0),
                            displayName = rows.string(1),
                            mimeType = rows.string(2),
                        ),
                    )
                }
            }
        }
    }

    private suspend fun scanInternal(root: File): Map<String, InternalFile> {
        val canonicalRoot = requireCanonicalWorkspaceRoot(root)
        val rootPath = canonicalRoot.toPath()
        val files = linkedMapOf<String, InternalFile>()
        val directories = ArrayDeque<File>().apply { add(canonicalRoot) }
        val budget = SyncBudget()
        var depth = 0
        while (directories.isNotEmpty()) {
            currentCoroutineContext().ensureActive()
            val directory = directories.removeLast()
            depth = rootPath.relativize(directory.toPath()).nameCount
            require(depth <= 64) { "workspace nesting exceeds the supported limit" }
            val entries = Files.newDirectoryStream(directory.toPath()).use { stream ->
                stream.toMutableList()
            }
            recoverInternalTransactions(canonicalRoot, directory, entries, configDirName)
            for (entry in entries) {
                currentCoroutineContext().ensureActive()
                budget.includeEntry()
                val relativePath = rootPath.relativize(entry).toString().replace(File.separatorChar, '/')
                if (isLocalSchedulerOwnerState(relativePath, configDirName) || isLingxiSyncArtifact(entry.fileName.toString())) continue
                val attributes = Files.readAttributes(
                    entry,
                    BasicFileAttributes::class.java,
                    LinkOption.NOFOLLOW_LINKS,
                )
                if (attributes.isSymbolicLink) continue
                val file = entry.toFile()
                if (!isSafeWorkspacePath(canonicalRoot, file)) continue
                if (attributes.isDirectory) {
                    directories.add(file)
                } else if (attributes.isRegularFile) {
                    if (!isSafeRelativePath(relativePath)) continue
                    val hashed = openInternalInput(file).use { sha256(it) }
                    budget.includeFile(hashed.sizeBytes)
                    files[relativePath] = InternalFile(file, hashed.sha256, hashed.sizeBytes)
                }
            }
        }
        return files
    }

    private suspend fun copyExternalToInternal(
        source: ExternalFile,
        workspace: File,
        relativePath: String,
        expected: InternalFile?,
    ) {
        require(isSafeRelativePath(relativePath))
        val root = requireCanonicalWorkspaceRoot(workspace)
        val target = File(root, relativePath)
        require(isSafeWorkspacePath(root, target)) { "copy escaped project workspace" }
        val requiredSpace = source.sizeBytes + MIN_FREE_SPACE_BYTES
        require(root.usableSpace >= requiredSpace) {
            "not enough free space to import $relativePath"
        }
        Files.createDirectories(checkNotNull(target.parentFile).toPath())
        require(requireCanonicalWorkspaceRoot(workspace) == root) {
            "project workspace changed during sync"
        }
        require(isSafeWorkspacePath(root, target)) { "copy target changed during sync" }
        val temp = File(target.parentFile, "${target.name}$SYNC_TEMP_MARKER${UUID.randomUUID()}")
        try {
            resolver.openInputStream(source.uri)?.use { input ->
                FileChannel.open(
                    temp.toPath(),
                    StandardOpenOption.CREATE_NEW,
                    StandardOpenOption.WRITE,
                    LinkOption.NOFOLLOW_LINKS,
                ).use { channel ->
                    Channels.newOutputStream(channel).use { output ->
                        val copied = copyAndHashCancellable(input, output)
                        check(
                            copied.sizeBytes == source.sizeBytes &&
                                copied.sha256 == source.sha256,
                        ) {
                            "external file changed while importing $relativePath"
                        }
                        channel.force(true)
                    }
                }
            } ?: throw IllegalStateException("cannot open external file: $relativePath")
            require(isSafeWorkspacePath(root, target)) { "copy target changed during sync" }
            commitInternalDocument(root, temp, target, expected?.sha256)
        } finally {
            Files.deleteIfExists(temp.toPath())
        }
    }

    private suspend fun writeExternal(
        treeUri: Uri,
        relativePath: String,
        source: InternalFile,
        workspaceRoot: File,
        expected: ExternalFile?,
    ) {
        require(isSafeRelativePath(relativePath))
        val canonicalWorkspaceRoot = requireCanonicalWorkspaceRoot(workspaceRoot)
        require(isSafeWorkspacePath(canonicalWorkspaceRoot, source.file)) {
            "source escaped project workspace"
        }
        val segments = relativePath.split('/')
        var parentUri = DocumentsContract.buildDocumentUriUsingTree(
            treeUri,
            DocumentsContract.getTreeDocumentId(treeUri),
        )
        for (name in segments.dropLast(1)) {
            currentCoroutineContext().ensureActive()
            val parent = parentUri
            parentUri = findChild(treeUri, parent, name, expectDirectory = true)
                ?: DocumentsContract.createDocument(
                    resolver,
                    parent,
                    DocumentsContract.Document.MIME_TYPE_DIR,
                    name,
                )?.also { created ->
                    if (findChild(treeUri, parent, name, expectDirectory = true) != created) throw SyncTargetChanged()
                }
                ?: throw IllegalStateException("cannot create external directory: $name")
        }
        val name = segments.last()
        require(requireCanonicalWorkspaceRoot(workspaceRoot) == canonicalWorkspaceRoot) {
            "project workspace changed during sync"
        }
        require(isSafeWorkspacePath(canonicalWorkspaceRoot, source.file)) {
            "source changed during sync"
        }
        commitExternalDocument(
            backend = documentBackend,
            parentUri = parentUri,
            targetUri = expected?.uri,
            expectedTargetSha256 = expected?.sha256,
            displayName = name,
            mimeType = "application/octet-stream",
            expectedSha256 = source.sha256,
            source = { openInternalInput(source.file) },
        )
    }

    private fun findChild(
        treeUri: Uri,
        parentUri: Uri,
        displayName: String,
        expectDirectory: Boolean,
    ): Uri? {
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(
            treeUri,
            DocumentsContract.getDocumentId(parentUri),
        )
        val matching = queryChildren(childrenUri).filter { it.displayName == displayName }
        require(matching.size <= 1) { "ambiguous external name: $displayName" }
        val row = matching.firstOrNull() ?: return null
        val isDirectory = row.mimeType == DocumentsContract.Document.MIME_TYPE_DIR
        require(isDirectory == expectDirectory) {
            "external path type conflicts with $displayName"
        }
        return DocumentsContract.buildDocumentUriUsingTree(treeUri, row.documentId)
    }

    private fun openInternalInput(file: File): InputStream =
        Channels.newInputStream(
            Files.newByteChannel(
                file.toPath(),
                setOf(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS),
            ),
        )

    private data class DocumentRow(
        val documentId: String,
        val displayName: String,
        val mimeType: String,
    )

    internal data class ExternalFile(
        val uri: Uri,
        val sha256: String,
        val sizeBytes: Long,
    )

    private data class InternalFile(
        val file: File,
        val sha256: String,
        val sizeBytes: Long,
    )

    private class SyncBudget {
        private var entries = 0
        private var totalBytes = 0L

        fun includeEntry() {
            entries++
            require(entries <= MAX_SYNC_ENTRIES) {
                "project contains more than $MAX_SYNC_ENTRIES entries"
            }
        }

        fun includeFile(sizeBytes: Long) {
            require(sizeBytes <= MAX_SYNC_FILE_BYTES) {
                "project contains a file larger than the supported sync limit"
            }
            totalBytes = Math.addExact(totalBytes, sizeBytes)
            require(totalBytes <= MAX_SYNC_TOTAL_BYTES) {
                "project exceeds the supported sync size"
            }
        }
    }
}

private class ContentResolverSafDocumentBackend(
    private val resolver: ContentResolver,
) : SafDocumentBackend<Uri> {
    override fun findDocument(parentUri: Uri, displayName: String): Uri? {
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(parentUri, DocumentsContract.getDocumentId(parentUri))
        val columns = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE)
        val cursor = resolver.query(childrenUri, columns, null, null, null)
            ?: throw IllegalStateException("cannot query external directory")
        return cursor.use {
            var result: Uri? = null
            while (it.moveToNext()) {
                if (it.string(1) != displayName) continue
                if (result != null || it.string(2) == DocumentsContract.Document.MIME_TYPE_DIR) throw SyncTargetChanged()
                result = DocumentsContract.buildDocumentUriUsingTree(parentUri, it.string(0))
            }
            result
        }
    }

    override fun createDocument(parentUri: Uri, mimeType: String, displayName: String): Uri =
        DocumentsContract.createDocument(resolver, parentUri, mimeType, displayName)
            ?: throw IllegalStateException("document provider could not create $displayName")

    override fun openInput(uri: Uri): InputStream =
        resolver.openInputStream(uri)
            ?: throw IllegalStateException("document provider could not read $uri")

    override fun openOutput(uri: Uri): OutputStream =
        resolver.openOutputStream(uri, "w")
            ?: throw IllegalStateException("document provider could not write $uri")

    override fun renameDocument(uri: Uri, displayName: String): Uri =
        DocumentsContract.renameDocument(resolver, uri, displayName)
            ?: throw IllegalStateException("document provider could not rename $displayName")

    override fun deleteDocument(uri: Uri) {
        check(DocumentsContract.deleteDocument(resolver, uri)) {
            "document provider could not delete $uri"
        }
    }
}

private data class HashedInput(
    val sha256: String,
    val sizeBytes: Long,
)

private suspend fun sha256(input: InputStream): HashedInput {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var sizeBytes = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val read = input.read(buffer)
        if (read < 0) break
        if (read > 0) {
            sizeBytes = Math.addExact(sizeBytes, read.toLong())
            require(sizeBytes <= MAX_SYNC_FILE_BYTES) {
                "project contains a file larger than the supported sync limit"
            }
            digest.update(buffer, 0, read)
        }
    }
    return HashedInput(
        sha256 = digest.digest().joinToString("") { "%02x".format(it) },
        sizeBytes = sizeBytes,
    )
}

private suspend fun copyCancellable(input: InputStream, output: OutputStream): Long {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var copied = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val read = input.read(buffer)
        if (read < 0) break
        if (read > 0) {
            copied = Math.addExact(copied, read.toLong())
            require(copied <= MAX_SYNC_FILE_BYTES) {
                "project contains a file larger than the supported sync limit"
            }
            output.write(buffer, 0, read)
        }
    }
    output.flush()
    return copied
}

private suspend fun copyAndHashCancellable(
    input: InputStream,
    output: OutputStream,
): HashedInput {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var copied = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val read = input.read(buffer)
        if (read < 0) break
        if (read > 0) {
            copied = Math.addExact(copied, read.toLong())
            require(copied <= MAX_SYNC_FILE_BYTES) {
                "project contains a file larger than the supported sync limit"
            }
            digest.update(buffer, 0, read)
            output.write(buffer, 0, read)
        }
    }
    output.flush()
    return HashedInput(
        sha256 = digest.digest().joinToString("") { "%02x".format(it) },
        sizeBytes = copied,
    )
}

/** link(2) creates a name exclusively. Android's Files.move without REPLACE_EXISTING
 * can still overwrite a target created between its existence check and rename(2). */
private fun linkIfVacant(source: File, target: File) {
    try {
        Files.createLink(target.toPath(), source.toPath())
    } catch (_: FileAlreadyExistsException) {
        throw SyncTargetChanged()
    }
}

private fun restoreInternalBackup(root: File, backup: File, target: File) {
    if (!isSafeWorkspacePath(root, backup) || !isSafeWorkspacePath(root, target) ||
        !Files.isRegularFile(backup.toPath(), LinkOption.NOFOLLOW_LINKS)) return
    linkIfVacant(backup, target)
    Files.delete(backup.toPath())
}

internal fun recoverInternalTransactions(root: File, directory: File, entries: MutableList<Path>, configDirName: String) {
    val backups = entries.mapNotNull { entry ->
        syncArtifactOriginalName(entry.fileName.toString(), SYNC_BACKUP_MARKER)?.let { it to entry.toFile() }
    }.groupBy({ it.first }, { it.second })
    for ((name, originals) in backups) {
        val target = File(directory, name)
        val relative = root.toPath().relativize(target.toPath()).toString()
        if (isLocalSchedulerOwnerState(relative, configDirName) || originals.size != 1 ||
            Files.exists(target.toPath(), LinkOption.NOFOLLOW_LINKS)) continue
        try {
            restoreInternalBackup(root, originals.single(), target)
            if (Files.isRegularFile(target.toPath(), LinkOption.NOFOLLOW_LINKS)) entries.add(target.toPath())
        } catch (_: SyncTargetChanged) { /* A new occupant wins. The backup remains intact. */ }
    }
}

internal suspend fun commitInternalDocument(root: File, temp: File, target: File, expectedSha256: String?) {
    currentCoroutineContext().ensureActive()
    require(isSafeWorkspacePath(root, target) && isSafeWorkspacePath(root, temp))
    if (expectedSha256 == null) {
        linkIfVacant(temp, target)
        return
    }
    val backup = File(target.parentFile, "${target.name}$SYNC_BACKUP_MARKER${UUID.randomUUID()}")
    if (!Files.isRegularFile(target.toPath(), LinkOption.NOFOLLOW_LINKS)) throw SyncTargetChanged()
    try {
        Files.move(target.toPath(), backup.toPath())
    } catch (_: NoSuchFileException) {
        throw SyncTargetChanged()
    }
    try {
        if (!isSafeWorkspacePath(root, backup) || !Files.isRegularFile(backup.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            throw SyncTargetChanged()
        }
        suspend fun verifyOriginal() {
            val hash = Files.newInputStream(backup.toPath(), LinkOption.NOFOLLOW_LINKS).use { sha256(it) }.sha256
            if (hash != expectedSha256) throw SyncTargetChanged(hash)
        }
        verifyOriginal()
        currentCoroutineContext().ensureActive()
        require(isSafeWorkspacePath(root, target) && isSafeWorkspacePath(root, temp))
        linkIfVacant(temp, target)
        // A background editor can still hold an open descriptor for the displaced file.
        verifyOriginal()
        if (!isSafeWorkspacePath(root, target) || !Files.isSameFile(target.toPath(), temp.toPath())) throw SyncTargetChanged()
        Files.delete(backup.toPath())
    } finally {
        if (Files.exists(backup.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            runCatching { restoreInternalBackup(root, backup, target) }
        }
    }
}

private fun Cursor.string(column: Int): String =
    getString(column) ?: throw IllegalStateException("document provider returned a null column")

private fun isSafeSegment(value: String): Boolean =
    value.isNotBlank() && value != "." && value != ".." && '/' !in value && '\\' !in value

private fun requireCanonicalWorkspaceRoot(root: File): File {
    val absolutePath = root.absoluteFile.toPath().normalize()
    require(!Files.isSymbolicLink(absolutePath)) { "project workspace cannot be a symbolic link" }
    val canonicalRoot = root.canonicalFile
    require(canonicalRoot.toPath() == absolutePath) {
        "project workspace escaped its managed location"
    }
    return canonicalRoot
}

/**
 * Reject every symbolic-link hop before a SAF sync reads or writes a workspace
 * entry. Guest-created links must never turn "sync this Project" into access to
 * another Project, `.lingxi`, provider state, or any other host path.
 *
 * The candidate may not exist yet (an import target), so both the lexical path
 * and every existing ancestor are checked before the canonical containment
 * check.
 */
internal fun isSafeWorkspacePath(root: File, candidate: File): Boolean {
    val absoluteRootPath = root.absoluteFile.toPath().normalize()
    if (Files.isSymbolicLink(absoluteRootPath)) return false
    val canonicalRoot = runCatching { root.canonicalFile }.getOrNull() ?: return false
    val rootPath = canonicalRoot.toPath()
    if (rootPath != absoluteRootPath) return false
    val candidatePath = candidate.absoluteFile.toPath().normalize()
    if (candidatePath == rootPath || !candidatePath.startsWith(rootPath)) return false

    var current: File? = candidate.absoluteFile
    while (current != null && current.toPath().normalize() != rootPath) {
        if (Files.isSymbolicLink(current.toPath())) return false
        current = current.parentFile
    }
    if (current == null) return false

    val canonicalCandidate = runCatching { candidate.canonicalFile.toPath() }.getOrNull()
        ?: return false
    return canonicalCandidate.startsWith(rootPath) && canonicalCandidate != rootPath
}
