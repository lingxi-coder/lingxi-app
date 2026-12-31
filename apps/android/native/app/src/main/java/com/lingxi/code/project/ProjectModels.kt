package com.lingxi.code.project

import com.lingxi.code.model.SessionMode
import java.io.File

enum class ProjectStorageKind(val wireName: String) {
    Internal("internal"),
    SafMirror("saf-mirror");

    companion object {
        fun fromWireName(value: String): ProjectStorageKind =
            entries.firstOrNull { it.wireName == value }
                ?: throw IllegalArgumentException("unknown project storage kind: $value")
    }
}

enum class ProjectSyncState(val label: String) {
    LocalOnly("本机"),
    Synced("已同步"),
    ChangesPending("有待同步更改"),
    Conflict("存在同步冲突"),
    AuthorizationLost("外部目录授权失效"),
    Syncing("同步中"),
    Error("同步失败"),
}

data class ProjectRecord(
    val id: String,
    val name: String,
    val storageKind: ProjectStorageKind,
    val createdAtEpochMillis: Long,
    val updatedAtEpochMillis: Long,
    val sourceTreeUri: String? = null,
    val sourceDisplayName: String? = null,
    val lastSyncAtEpochMillis: Long? = null,
    val lastActiveSessionId: String? = null,
    val syncState: ProjectSyncState =
        if (storageKind == ProjectStorageKind.Internal) {
            ProjectSyncState.LocalOnly
        } else {
            ProjectSyncState.ChangesPending
        },
    val directory: String = "",
    val activeDirectory: String = directory,
    val additionalDirectories: List<String> = emptyList(),
    /** A project can appear in either space without copying its files. */
    val visibleModes: Set<SessionMode>,
    /** Exact app-private source selection to offer for explicit authoring recovery. */
    val authoringIntentId: String? = null,
    /** Only a dedicated internal project may own a personal Bot. */
    val personalBot: PersonalBotProfile? = null,
)

data class SessionWorkspaceState(
    val sessionId: String,
    val cwd: String,
    val projectRoot: String,
    val additionalDirectories: List<String>,
    val transcriptPath: String,
)

data class ProjectWorkspace(
    val projectId: String,
    val hostPath: String,
    val guestPath: String = "",
    val additionalDirectories: List<String> = emptyList(),
) {
    val hostDirectory: File get() = File(hostPath)
}

data class ProjectSessionSummary(
    val sessionId: String,
    val title: String,
    val messageCount: Int,
    val relativeTime: String,
    val updatedAtEpochMillis: Long,
    val mode: SessionMode,
    val isArchived: Boolean = false,
    val pendingCatalogConfirmation: Boolean = false,
    val workspaceDirectory: String? = null,
    val originalProjectDirectory: String? = null,
    val transcriptPath: String? = null,
    val hasUserTitle: Boolean = false,
)

data class ProjectSyncFile(
    val relativePath: String,
    val sha256: String,
    val sizeBytes: Long,
)

data class ProjectSyncBaseline(
    val files: Map<String, ProjectSyncFile> = emptyMap(),
)

data class ProjectSyncConflict(
    val projectId: String,
    val relativePath: String,
    val internalSha256: String?,
    val externalSha256: String?,
    val baselineSha256: String?,
)

data class ProjectSnapshot(
    val record: ProjectRecord,
    val workspace: ProjectWorkspace,
    val sessions: List<ProjectSessionSummary>,
    val sourceWorkspace: ProjectWorkspace = workspace,
)

enum class ProjectOperationKind {
    Create,
    Import,
    Switch,
    RefreshSessions,
    Reimport,
    Export,
    ResolveConflicts,
}

data class ProjectOperation(
    val kind: ProjectOperationKind,
    val projectId: String? = null,
    val message: String,
)

data class ProjectStoreState(
    val projects: List<ProjectSnapshot> = emptyList(),
    val activeProjectId: String? = null,
    val globalSessions: List<ProjectSessionSummary> = emptyList(),
    val conflicts: List<ProjectSyncConflict> = emptyList(),
    val loading: Boolean = true,
    /** The persistent indexes could not be validated; do not select an owner. */
    val storageUnavailable: Boolean = false,
    val unavailableScopes: List<String> = emptyList(),
    val operation: ProjectOperation? = null,
    val errorMessage: String? = null,
) {
    val activeProject: ProjectSnapshot?
        get() = projects.firstOrNull { it.record.id == activeProjectId }
}

internal fun repositoryFailureState(
    previous: ProjectStoreState,
    recovered: ProjectStoreState?,
    message: String?,
    unavailableScopes: List<String> = emptyList(),
): ProjectStoreState = (recovered?.copy(conflicts = previous.conflicts, operation = previous.operation)
    ?: previous.copy(loading = false, storageUnavailable = true, unavailableScopes = unavailableScopes))
    .copy(errorMessage = message)

internal class ProjectCatalogUnavailableException(
    val scopes: List<String>,
    message: String,
    cause: Throwable? = null,
) : IllegalStateException(message, cause)

internal fun requireOwnerRegistryPresent(present: Boolean, observedBefore: Boolean, hasIndexedOwners: Boolean) {
    if (!present && (observedBefore || hasIndexedOwners)) {
        throw ProjectCatalogUnavailableException(listOf("owner-registry"), "Conversation owner registry is missing")
    }
}

internal fun requireMatchingSessionOwners(
    indexed: Map<String, ScopeStateStore.SessionOwner>,
    recorded: Map<String, ScopeStateStore.SessionOwner>,
) {
    indexed.forEach { (id, owner) ->
        val existing = recorded[id] ?: return@forEach
        if (existing != owner) {
            val scopes = listOf(existing.scopeKey, owner.scopeKey).distinct().sorted()
            throw ProjectCatalogUnavailableException(scopes, "Session $id has conflicting recorded owners: ${scopes.joinToString()}")
        }
    }
}

enum class ConflictResolution {
    KeepInternal,
    KeepExternal,
}
