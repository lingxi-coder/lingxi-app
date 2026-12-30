package com.lingxi.code.project

import android.content.Context
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.canonicalSessionId
import com.lingxi.code.model.conversationScopeFromKey
import com.lingxi.code.model.sessionStateKey
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.nio.file.Files

/**
 * Small durable conversation state — the last-active session id and unsent
 * composer drafts, keyed by [com.lingxi.code.model.ConversationScope]
 * persistence keys (`global` / `project.<id>` / `app.<id>`), plus which scope
 * was active last. JSON in app-private files with the same atomic
 * write-validate-rename discipline as [ProjectRepository] (shared
 * [ProjectAtomicWriter]).
 *
 * This store is authoritative for mode-scoped active sessions, drafts per
 * conversation, and the active workspace.
 *
 * All suspend entry points hop to [Dispatchers.IO] and serialize on one mutex,
 * so callers may invoke them from the main thread (e.g. per-keystroke draft
 * mirroring) without jank or torn writes.
 */
class ScopeStateStore internal constructor(
    private val file: File,
    private val writer: ProjectAtomicWriter = DefaultProjectAtomicWriter(),
) {
    constructor(context: Context) : this(File(context.filesDir, SCOPE_STATE_FILE))

    // Screens recreate this store, but all instances write the same app file.
    private val mutex = stateMutex

    data class ScopeState(val lastActiveSessionId: String? = null, val ordinaryDraftId: String? = null)

    data class WorkspacePresentationState(
        val pinnedAtEpochMillis: Long? = null,
        val collapsed: Boolean = false,
    )

    data class ConversationHandoff(
        val sourceScope: String,
        val sourceSessionId: String,
        val sourceMode: SessionMode,
        val targetMode: SessionMode,
        val cutoff: String,
        val requestId: String,
    )

    data class SessionOwner(val scopeKey: String, val mode: SessionMode)

    /** An explicit workspace pick on an unsent conversation creates a separate owner. */
    data class WorkspaceDraft(
        val sourceScope: String,
        val sourceSessionId: String,
        val targetSessionId: String,
        val text: String,
    )

    /** Shared across store instances; emitted only after a durable owner claim. */
    val ownerChanges: kotlinx.coroutines.flow.StateFlow<Long> get() = ownerRevision

    suspend fun validate() = withContext(Dispatchers.IO) {
        mutex.withLock { load() }
        Unit
    }

    suspend fun readConversationHandoff(scopeKey: String, sessionId: String): ConversationHandoff? =
        withContext(Dispatchers.IO) { mutex.withLock { load().handoffs[conversationDraftKey(scopeKey, canonicalSessionId(sessionId))] } }

    /** Each space remembers its own last location across process restarts. */
    suspend fun readActiveScopeKey(mode: SessionMode): String? = withContext(Dispatchers.IO) {
        mutex.withLock {
            load().activeScopes[mode.wireValue]
        }
    }

    suspend fun persistActiveSelection(
        scopeKey: String,
        mode: SessionMode,
        workspaceDraft: WorkspaceDraft? = null,
        indexedSessionId: String? = null,
        ordinaryDraftId: String? = null,
        allowCommit: () -> Boolean = { true },
    ): Boolean = withContext(Dispatchers.IO) {
        mutex.withLock {
            val snapshot = load()
            // A previously indexed owner can restore its exact slot in the
            // same write as its mode, even if the app closes before recomposition.
            val scopes = if (indexedSessionId == null && ordinaryDraftId == null) snapshot.scopes else {
                val selected = indexedSessionId?.let(::canonicalSessionId)
                val ordinary = ordinaryDraftId?.let(::canonicalSessionId)
                val owner = SessionOwner(scopeKey, mode)
                if (selected != null && snapshot.sessionOwners[selected] != owner) return@withLock false
                if (ordinary != null && (scopeKey == "scheduled" || workspaceDraft != null ||
                        snapshot.sessionOwners[ordinary] != owner || (selected != null && selected != ordinary) ||
                        conversationDraftKey(scopeKey, ordinary) in snapshot.handoffs)) return@withLock false
                val slot = conversationScopeFromKey(scopeKey)?.sessionStateKey(mode) ?: return@withLock false
                val current = snapshot.scopes[slot] ?: ScopeState()
                snapshot.scopes + (slot to ScopeState(selected ?: current.lastActiveSessionId, ordinary ?: current.ordinaryDraftId))
            }
            val selection = snapshot.copy(activeMode = mode, scopes = scopes,
                activeScopes = snapshot.activeScopes + (mode.wireValue to scopeKey))
            val next = if (workspaceDraft == null) selection else {
                // Move only user-visible text and its original backlink, never the
                // source's approvals or workspace. Leave its own draft recoverable.
                val from = canonicalSessionId(workspaceDraft.sourceSessionId)
                val to = canonicalSessionId(workspaceDraft.targetSessionId)
                if (from == to || scopeKey == workspaceDraft.sourceScope ||
                    snapshot.sessionOwners[from] != SessionOwner(workspaceDraft.sourceScope, mode) ||
                    snapshot.sessionOwners[to] != SessionOwner(scopeKey, mode)) return@withLock false
                val source = conversationDraftKey(workspaceDraft.sourceScope, from)
                val target = conversationDraftKey(scopeKey, to)
                if (target in snapshot.handoffs || !snapshot.conversationDrafts[target].isNullOrEmpty()) return@withLock false
                val origin = snapshot.handoffs[source]
                if (origin != null && (origin.targetMode != mode || origin.sourceMode == mode)) return@withLock false
                selection.copy(
                    conversationDrafts = snapshot.conversationDrafts + (target to workspaceDraft.text),
                    handoffs = if (origin == null) snapshot.handoffs else snapshot.handoffs + (target to origin),
                )
            }
            writeGuarded(next, allowCommit)
        }
    }

    /** A UUID has one logical workspace and creation mode, independent of cwd. */
    suspend fun claimSessionOwner(
        sessionId: String,
        scopeKey: String,
        mode: SessionMode,
        allowNew: () -> Boolean = { true },
    ): Boolean = claimSessionOwner(sessionId, scopeKey, mode, allowNew, null)

    internal suspend fun claimCronSessionOwner(sessionId: String, scopeKey: String, mode: SessionMode, token: Long): Boolean =
        claimSessionOwner(sessionId, scopeKey, mode, { true }, token)

    private suspend fun claimSessionOwner(
        sessionId: String,
        scopeKey: String,
        mode: SessionMode,
        allowNew: () -> Boolean,
        reservationToken: Long?,
    ): Boolean =
        withContext(Dispatchers.IO) {
            mutex.withLock {
                val id = canonicalSessionId(sessionId)
                require(id.isNotBlank() && id != "new")
                require(com.lingxi.code.model.conversationScopeFromKey(scopeKey) != null) { "Invalid session owner scope" }
                val snapshot = load()
                val owner = SessionOwner(scopeKey, mode)
                val previous = snapshot.sessionOwners[id]
                if (previous != null) return@withLock previous == owner
                val gate = com.lingxi.code.conversation.SessionAdmissionGate
                val token = synchronized(gate.lock) {
                    if (!allowNew()) null else gate.beginOwnerWrite(id, scopeKey, mode, reservationToken)
                } ?: return@withLock false
                try {
                    // The UUID remains reserved while disk reads and fsync run.
                    // Other owners and navigation do not need the global gate.
                    while (true) {
                        val receiptVersion = gate.receiptVersion()
                        val read = runCatching {
                            com.lingxi.code.cron.CronRunHistoryStore(File(file.parentFile, "cron/history")).validatedOwnerReceipts()
                        }
                        if (receiptVersion != gate.receiptVersion()) continue
                        val receipts = read.getOrThrow()
                        snapshot.sessionOwners.filterValues { it.scopeKey == "scheduled" }.forEach { (savedId, savedOwner) ->
                            check(receipts.any { canonicalSessionId(checkNotNull(it.sessionId)) == savedId &&
                                it.sessionScopeKey == savedOwner.scopeKey && it.sessionMode == savedOwner.mode.wireValue }) {
                                "scheduled session $savedId is missing its owner receipt"
                            }
                        }
                        if (owner.scopeKey == "scheduled" && receipts.none {
                                canonicalSessionId(checkNotNull(it.sessionId)) == id &&
                                    it.sessionScopeKey == owner.scopeKey && it.sessionMode == owner.mode.wireValue
                            }) return@withLock false
                        for (receipt in receipts) {
                            val receiptId = canonicalSessionId(checkNotNull(receipt.sessionId))
                            val receiptOwner = SessionOwner(checkNotNull(receipt.sessionScopeKey),
                                com.lingxi.code.model.sessionModeFromWireValue(checkNotNull(receipt.sessionMode)))
                            val recorded = snapshot.sessionOwners[receiptId]
                            check(recorded == null || recorded == receiptOwner) { "scheduled session $receiptId has conflicting recorded owners" }
                            if (receiptId == id && receiptOwner != owner) return@withLock false
                        }
                        val published = writeGuarded(snapshot.copy(sessionOwners = snapshot.sessionOwners + (id to owner))) {
                            val runtime = gate.runtimeIdentity(id)
                            allowNew() && gate.permitsOwnerWrite(token, id, reservationToken) &&
                                gate.receiptVersion() == receiptVersion &&
                                (runtime == null || (runtime.workspace == scopeKey && runtime.mode == mode))
                        }
                        if (published) {
                            ownerRevision.value += 1L
                            return@withLock true
                        }
                        val retry = synchronized(gate.lock) {
                            allowNew() && gate.permitsOwnerWrite(token, id, reservationToken) &&
                                gate.receiptVersion() != receiptVersion
                        }
                        if (!retry) return@withLock false
                    }
                    @Suppress("UNREACHABLE_CODE") false
                } finally {
                    gate.finishOwnerWrite(token)
                }
            }
        }

    suspend fun readSessionOwners(): Map<String, SessionOwner> = withContext(Dispatchers.IO) {
        mutex.withLock { load().sessionOwners }
    }

    /** Read claims while serializing with durable owner changes. */
    internal suspend fun <T> withSessionOwnersLocked(block: (Map<String, SessionOwner>) -> T): T = withContext(Dispatchers.IO) {
        mutex.withLock { block(load().sessionOwners) }
    }

    /** Validate all known owners before committing newly discovered SDK receipts. */
    internal suspend fun reconcileCronReceipts(
        discovered: List<com.lingxi.code.cron.CronRunRecord>,
        indexed: Map<String, SessionOwner>,
        indexedPaths: Map<String, String>,
        knownProjectIds: Set<String> = emptySet(),
        reservationToken: Long? = null,
    ): List<com.lingxi.code.cron.CronRunRecord> = withContext(Dispatchers.IO) {
        mutex.withLock {
            val snapshot = load()
            val history = com.lingxi.code.cron.CronRunHistoryStore(File(file.parentFile, "cron/history"))
            val deferred = discovered.filter { run ->
                val identity = com.lingxi.code.cron.CronOwnerIdentity(checkNotNull(run.sessionId),
                    checkNotNull(run.sessionTranscriptPath), checkNotNull(run.sessionMode), checkNotNull(run.sessionScopeKey))
                com.lingxi.code.conversation.SessionAdmissionGate.deferReceiptForOtherCron(
                    com.lingxi.code.conversation.SessionAdmissionGate.ReceiptIdentity(
                        canonicalSessionId(identity.sessionId), identity.scopeKey,
                        com.lingxi.code.cron.validateCronOwnerIdentity(identity), identity.transcriptPath), reservationToken)
            }
            val ready = discovered - deferred.toSet()
            history.withReceiptReservations(ready, reservationToken) {
                val combined = history.validatedOwnerReceipts() + discovered
                if (combined.isNotEmpty() && !file.exists() && !Files.isSymbolicLink(file.toPath())) {
                    throw ProjectCatalogUnavailableException(listOf("owner-registry"),
                        "Conversation owner registry is missing while scheduled owners exist")
                }
                combined.groupBy { canonicalSessionId(checkNotNull(it.sessionId)) }.forEach { (id, group) ->
                    val identities = group.map { Triple(it.sessionScopeKey, it.sessionMode, it.sessionTranscriptPath) }.distinct()
                    check(identities.size == 1) { "scheduled session $id has conflicting transcript identities" }
                    val run = group.first()
                    val owner = SessionOwner(checkNotNull(run.sessionScopeKey),
                        com.lingxi.code.model.sessionModeFromWireValue(checkNotNull(run.sessionMode)))
                    val project = com.lingxi.code.model.conversationScopeFromKey(owner.scopeKey) as? com.lingxi.code.model.ConversationScope.Project
                    if (project != null && project.projectId !in knownProjectIds) {
                        throw ProjectCatalogUnavailableException(listOf(owner.scopeKey), "Scheduled project owner is unavailable")
                    }
                    val other = listOfNotNull(indexed[id], snapshot.sessionOwners[id]).firstOrNull { it != owner }
                    if (other != null) throw ProjectCatalogUnavailableException(
                        listOf("scheduled", owner.scopeKey, other.scopeKey).distinct().sorted(),
                        "Session $id has conflicting scheduled and recorded owners")
                    if (indexedPaths[id] != null && indexedPaths[id] != run.sessionTranscriptPath) {
                        throw ProjectCatalogUnavailableException(listOf("scheduled", owner.scopeKey).distinct().sorted(),
                            "Session $id has conflicting transcript identities")
                    }
                }
                snapshot.sessionOwners.filterValues { it.scopeKey == "scheduled" }.forEach { (id, owner) ->
                    check(combined.any { canonicalSessionId(checkNotNull(it.sessionId)) == id &&
                        it.sessionScopeKey == owner.scopeKey && it.sessionMode == owner.mode.wireValue }) {
                        "scheduled session $id is missing its owner receipt"
                    }
                }
                history.mergeSdkOwnerReceipts(ready)
                history.validatedOwnerReceipts() + deferred
            }
        }
    }

    suspend fun matchesSessionOwner(sessionId: String, scopeKey: String, mode: SessionMode): Boolean =
        withContext(Dispatchers.IO) {
            mutex.withLock {
                val owner = load().sessionOwners[canonicalSessionId(sessionId)]
                owner == null || owner == SessionOwner(scopeKey, mode)
            }
        }

    /** Persist the draft and its origin together so neither can outlive the other. */
    suspend fun persistHandoffDraft(
        scopeKey: String, sessionId: String, draft: String, handoff: ConversationHandoff,
    ): String {
        val id = canonicalSessionId(sessionId)
        val sourceId = canonicalSessionId(handoff.sourceSessionId)
        require(id.isNotBlank() && id != "new" && sourceId.isNotBlank() && sourceId != "new" && id != sourceId)
        require(handoff.sourceMode != handoff.targetMode && handoff.requestId.isNotBlank())
        val origin = handoff.copy(sourceSessionId = sourceId)
        val key = conversationDraftKey(scopeKey, id)
        var merged = draft
        mutate { snapshot ->
            snapshot.sessionOwners[sourceId]?.let { require(it == SessionOwner(origin.sourceScope, origin.sourceMode)) }
            snapshot.sessionOwners[id]?.let { require(it == SessionOwner(scopeKey, origin.targetMode)) }
            snapshot.handoffs[key]?.let { require(it == origin) { "Handoff source changed" } }
            // Another visible owner may have saved edits while the handoff was
            // being prepared. Preserve those bytes in this same durable write,
            // before the in-memory owner queues its latest value.
            merged = com.lingxi.code.conversation.mergeHandoffDraft(draft, snapshot.conversationDrafts[key].orEmpty())
            snapshot.copy(conversationDrafts = snapshot.conversationDrafts + (key to merged),
                handoffs = snapshot.handoffs + (key to origin))
        }
        return merged
    }

    suspend fun readActiveMode(): SessionMode? = withContext(Dispatchers.IO) {
        mutex.withLock { load().activeMode }
    }

    suspend fun readSelectedMode(): SessionMode? = withContext(Dispatchers.IO) {
        mutex.withLock { load().selectedMode }
    }

    suspend fun read(scopeKey: String): ScopeState? = withContext(Dispatchers.IO) {
        mutex.withLock { load().scopes[scopeKey] }
    }

    suspend fun readConversationDraft(scopeKey: String, sessionId: String): String? = withContext(Dispatchers.IO) {
        mutex.withLock {
            val owner = canonicalSessionId(sessionId)
            load().conversationDrafts[conversationDraftKey(scopeKey, owner)]
        }
    }

    /** One off-main read for the list. Never offer another workspace's draft, even for the same UUID. */
    internal suspend fun readComposerDrafts(): Map<ComposerKey, ComposerDraft> = withContext(Dispatchers.IO) {
        mutex.withLock {
            val snapshot = load()
            buildMap {
                for ((id, owner) in snapshot.sessionOwners) {
                    val scope = conversationScopeFromKey(owner.scopeKey) ?: continue
                    val key = conversationDraftKey(owner.scopeKey, id)
                    val hasText = !snapshot.conversationDrafts[key].isNullOrBlank()
                    val handoff = snapshot.handoffs[key]?.targetMode == owner.mode
                    val ordinary = snapshot.scopes[scope.sessionStateKey(owner.mode)]?.ordinaryDraftId == id
                    if (hasText || handoff || ordinary) {
                        put(ComposerKey(scope, owner.mode, id), ComposerDraft(hasText, handoff, ordinary = ordinary))
                    }
                }
            }
        }
    }

    suspend fun persistConversationDraft(scopeKey: String, sessionId: String, draft: String) {
        require(sessionId.isNotBlank() && sessionId != "new")
        mutate { snapshot ->
            snapshot.copy(conversationDrafts = snapshot.conversationDrafts +
                (conversationDraftKey(scopeKey, canonicalSessionId(sessionId)) to draft))
        }
    }

    suspend fun readWorkspacePresentation(): Map<String, WorkspacePresentationState> = withContext(Dispatchers.IO) {
        mutex.withLock { load().workspacePresentation }
    }

    /** Pinned sessions, keyed by session id with the pin time in epoch millis. */
    suspend fun readPinnedSessions(): Map<String, Long> = withContext(Dispatchers.IO) {
        mutex.withLock { load().pinnedSessions }
    }

    suspend fun readSessionOrders(): Map<String, List<String>> = withContext(Dispatchers.IO) {
        mutex.withLock { load().sessionOrders }
    }

    suspend fun persistSessionOrder(group: String, ids: List<String>) {
        require(isSessionOrderGroup(group) && ids.none { it.isBlank() } && ids.distinct().size == ids.size)
        mutate { it.copy(sessionOrders = it.sessionOrders + (group to ids)) }
    }

    /** When the user last opened the scheduled-task page; 0 when they never have. */
    suspend fun readCronResultsSeenAt(): Long = withContext(Dispatchers.IO) {
        mutex.withLock { load().cronResultsSeenAtEpochMillis }
    }

    suspend fun persistSelectedMode(mode: SessionMode) {
        mutate { it.copy(selectedMode = mode) }
    }

    suspend fun persistLastActiveSession(scopeKey: String, sessionId: String?, allowCommit: () -> Boolean = { true }): Boolean =
        withContext(Dispatchers.IO) {
            mutex.withLock {
                val snapshot = load()
                val current = snapshot.scopes[scopeKey] ?: ScopeState()
                writeGuarded(snapshot.copy(scopes = snapshot.scopes + (scopeKey to current.copy(lastActiveSessionId = sessionId))), allowCommit)
            }
        }

    suspend fun persistWorkspacePinned(workspaceKey: String, pinnedAtEpochMillis: Long?) {
        mutate { snapshot ->
            val current = snapshot.workspacePresentation[workspaceKey] ?: WorkspacePresentationState()
            snapshot.copy(
                workspacePresentation = snapshot.workspacePresentation + (
                    workspaceKey to current.copy(pinnedAtEpochMillis = pinnedAtEpochMillis)
                ),
            )
        }
    }

    suspend fun persistWorkspaceCollapsed(workspaceKey: String, collapsed: Boolean) {
        mutate { snapshot ->
            val current = snapshot.workspacePresentation[workspaceKey] ?: WorkspacePresentationState()
            snapshot.copy(
                workspacePresentation = snapshot.workspacePresentation + (
                    workspaceKey to current.copy(collapsed = collapsed)
                ),
            )
        }
    }

    /** Pin a session, or unpin it when [pinnedAtEpochMillis] is null. */
    suspend fun persistSessionPinned(sessionId: String, pinnedAtEpochMillis: Long?) {
        mutate { snapshot ->
            snapshot.copy(
                pinnedSessions = if (pinnedAtEpochMillis == null) {
                    snapshot.pinnedSessions - sessionId
                } else {
                    snapshot.pinnedSessions + (sessionId to pinnedAtEpochMillis)
                },
            )
        }
    }

    suspend fun persistCronResultsSeenAt(epochMillis: Long) {
        mutate { it.copy(cronResultsSeenAtEpochMillis = epochMillis) }
    }

    private data class Snapshot(
        val activeMode: SessionMode = SessionMode.Code,
        val activeScopes: Map<String, String> = emptyMap(),
        val selectedMode: SessionMode? = null,
        val sessionOwners: Map<String, SessionOwner> = emptyMap(),
        val scopes: Map<String, ScopeState> = emptyMap(),
        val conversationDrafts: Map<String, String> = emptyMap(),
        val handoffs: Map<String, ConversationHandoff> = emptyMap(),
        val workspacePresentation: Map<String, WorkspacePresentationState> = emptyMap(),
        val pinnedSessions: Map<String, Long> = emptyMap(),
        val sessionOrders: Map<String, List<String>> = emptyMap(),
        val cronResultsSeenAtEpochMillis: Long = 0L,
    )

    private suspend fun mutate(transform: (Snapshot) -> Snapshot) {
        withContext(Dispatchers.IO) {
            mutex.withLock {
                val next = transform(load())
                write(next)
            }
        }
    }

    private val observationKey: String = file.absoluteFile.normalize().path

    /** Never recreate a previously observed file or overwrite a corrupt one. */
    private fun load(): Snapshot {
        val symbolicLink = Files.isSymbolicLink(file.toPath())
        if (symbolicLink || file.exists()) {
            observedStateFiles.add(observationKey)
            require(!symbolicLink && file.isFile) { "Conversation state is not a file: $file" }
            return decode(file.readText(Charsets.UTF_8))
        }
        check(observationKey !in observedStateFiles) { "Conversation state is missing: $file" }
        return Snapshot()
    }

    private fun write(snapshot: Snapshot) {
        writer.write(file, encode(snapshot)) { decode(it) }
        observedStateFiles.add(observationKey)
    }

    /** Encode and fsync without blocking navigation; validate immediately at publication. */
    private fun writeGuarded(snapshot: Snapshot, allowCommit: () -> Boolean): Boolean {
        var published = false
        writer.writeGuarded(file, encode(snapshot), { decode(it) }) { commit ->
            synchronized(com.lingxi.code.conversation.SessionAdmissionGate.lock) {
                if (allowCommit()) {
                    commit()
                    published = true
                }
            }
        }
        if (published) observedStateFiles.add(observationKey)
        return published
    }

    private fun encode(snapshot: Snapshot): String = JSONObject()
        .put("version", 2)
        .put("activeMode", snapshot.activeMode.wireValue)
        .put("activeScopes", JSONObject(snapshot.activeScopes))
        .put("selectedMode", snapshot.selectedMode?.wireValue)
        .put("sessionOwners", JSONObject().also { owners ->
            snapshot.sessionOwners.forEach { (id, owner) ->
                owners.put(id, JSONObject().put("scope", owner.scopeKey).put("mode", owner.mode.wireValue))
            }
        })
        .put(
            "scopes",
            JSONObject().also { scopes ->
                snapshot.scopes.forEach { (key, state) ->
                    scopes.put(
                        key,
                        JSONObject().put("lastActiveSessionId", state.lastActiveSessionId)
                            .put("ordinaryDraftId", state.ordinaryDraftId),
                    )
                }
            },
        )
        .put("conversationDrafts", JSONObject().also { drafts ->
            snapshot.conversationDrafts.forEach { (key, value) -> drafts.put(key, value) }
        })
        .put("handoffs", JSONObject().also { records ->
            snapshot.handoffs.forEach { (key, value) ->
                records.put(key, JSONObject().put("sourceScope", value.sourceScope)
                    .put("sourceSessionId", value.sourceSessionId).put("sourceMode", value.sourceMode.wireValue)
                    .put("targetMode", value.targetMode.wireValue).put("cutoff", value.cutoff)
                    .put("requestId", value.requestId))
            }
        })
        .put(
            "workspacePresentation",
            JSONObject().also { prefs ->
                snapshot.workspacePresentation.forEach { (key, state) ->
                    prefs.put(
                        key,
                        JSONObject()
                            .put("pinnedAtEpochMillis", state.pinnedAtEpochMillis)
                            .put("collapsed", state.collapsed),
                    )
                }
            },
        )
        .put(
            "pinnedSessions",
            JSONObject().also { pins ->
                snapshot.pinnedSessions.forEach { (sessionId, at) -> pins.put(sessionId, at) }
            },
        )
        .put("sessionOrders", JSONObject().also { orders ->
            snapshot.sessionOrders.forEach { (key, ids) -> orders.put(key, org.json.JSONArray(ids)) }
        })
        .put("cronResultsSeenAtEpochMillis", snapshot.cronResultsSeenAtEpochMillis)
        .toString(2).escapeSurrogateCodeUnits()

    private fun decode(text: String): Snapshot {
        val json = JSONObject(text)
        require(json.getInt("version") == 2)
        val scopesJson = json.getJSONObject("scopes")
        val scopes = buildMap {
            scopesJson.keys().forEach { key ->
                val entry = scopesJson.getJSONObject(key)
                val lastSessionId = if (entry.isNull("lastActiveSessionId")) null
                    else entry.optString("lastActiveSessionId").takeIf { it.isNotBlank() }
                put(
                    key,
                    ScopeState(lastActiveSessionId = lastSessionId,
                        ordinaryDraftId = entry.optString("ordinaryDraftId").takeIf { it.isNotBlank() }),
                )
            }
        }
        val draftsJson = json.getJSONObject("conversationDrafts")
        val conversationDrafts = buildMap {
            draftsJson.keys().forEach { key -> put(key, draftsJson.getString(key)) }
        }
        val activeScopesJson = json.getJSONObject("activeScopes")
        val activeScopes = buildMap {
            activeScopesJson.keys().forEach { key ->
                com.lingxi.code.model.sessionModeFromWireValue(key)
                put(key, activeScopesJson.getString(key))
            }
        }
        val ownersJson = json.getJSONObject("sessionOwners")
        val sessionOwners = buildMap {
            ownersJson.keys().forEach { id ->
                val owner = ownersJson.getJSONObject(id)
                require(id.isNotBlank() && id != "new" && canonicalSessionId(id) == id) { "Invalid session owner id" }
                val scope = owner.getString("scope")
                require(com.lingxi.code.model.conversationScopeFromKey(scope) != null) { "Invalid session owner scope" }
                put(id, SessionOwner(scope,
                    com.lingxi.code.model.sessionModeFromWireValue(owner.getString("mode"))))
            }
        }
        val handoffsJson = json.getJSONObject("handoffs")
        val handoffs = buildMap {
            handoffsJson.keys().forEach { key ->
                val entry = handoffsJson.getJSONObject(key)
                put(key, ConversationHandoff(entry.getString("sourceScope"), entry.getString("sourceSessionId"),
                    com.lingxi.code.model.sessionModeFromWireValue(entry.getString("sourceMode")),
                    com.lingxi.code.model.sessionModeFromWireValue(entry.getString("targetMode")),
                    entry.getString("cutoff"), entry.getString("requestId")))
            }
        }
        val workspacePresentationJson = json.getJSONObject("workspacePresentation")
        val workspacePresentation = buildMap {
            workspacePresentationJson.keys().forEach { key ->
                val entry = workspacePresentationJson.getJSONObject(key)
                put(
                    key,
                    WorkspacePresentationState(
                        pinnedAtEpochMillis = if (entry.isNull("pinnedAtEpochMillis")) {
                            null
                        } else {
                            entry.getLong("pinnedAtEpochMillis").also { require(it > 0L) }
                        },
                        collapsed = entry.getBoolean("collapsed"),
                    ),
                )
            }
        }
        val pinnedSessionsJson = json.getJSONObject("pinnedSessions")
        val pinnedSessions = buildMap {
            pinnedSessionsJson.keys().forEach { sessionId ->
                put(sessionId, pinnedSessionsJson.getLong(sessionId).also { require(it > 0L) })
            }
        }
        // Presentation state is optional and must never invalidate owner or draft records.
        val sessionOrders = buildMap {
            json.optJSONObject("sessionOrders")?.let { orders ->
                orders.keys().forEach { key ->
                    if (!isSessionOrderGroup(key)) return@forEach
                    val values = orders.optJSONArray(key) ?: return@forEach
                    val ids = (0 until values.length()).mapNotNull { values.opt(it) as? String }
                    if (ids.size == values.length() && ids.none { it.isBlank() }) put(key, ids.distinct())
                }
            }
        }
        return Snapshot(
            activeMode = com.lingxi.code.model.sessionModeFromWireValue(json.getString("activeMode")),
            activeScopes = activeScopes,
            selectedMode = if (json.isNull("selectedMode")) null
                else com.lingxi.code.model.sessionModeFromWireValue(json.getString("selectedMode")),
            sessionOwners = sessionOwners,
            scopes = scopes,
            conversationDrafts = conversationDrafts,
            handoffs = handoffs,
            workspacePresentation = workspacePresentation,
            pinnedSessions = pinnedSessions,
            sessionOrders = sessionOrders,
            cronResultsSeenAtEpochMillis = json.getLong("cronResultsSeenAtEpochMillis"),
        )
    }

    companion object {
        internal const val SCOPE_STATE_FILE = "scope-state.json"
        private val stateMutex = Mutex()
        private val ownerRevision = kotlinx.coroutines.flow.MutableStateFlow(0L)
        // All access is serialized by stateMutex, including across store instances.
        private val observedStateFiles = mutableSetOf<String>()
        private fun isSessionOrderGroup(key: String): Boolean {
            val mode = key.substringBefore(':')
            val scope = key.substringAfter(':', "")
            return SessionMode.entries.any { it.wireValue == mode } &&
                (scope == "global" || com.lingxi.code.model.conversationScopeFromKey(scope) is com.lingxi.code.model.ConversationScope.Project)
        }

        private fun conversationDraftKey(scopeKey: String, sessionId: String) = "$scopeKey#session:$sessionId"
    }
}

/** JSON can escape isolated UTF-16 units; UTF-8 encoding alone replaces them. */
private fun String.escapeSurrogateCodeUnits(): String = buildString(length) {
    for (unit in this@escapeSurrogateCodeUnits) {
        if (unit.isSurrogate()) append("\\u").append(unit.code.toString(16).padStart(4, '0'))
        else append(unit)
    }
}
