package com.lingxi.code.teams

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.File
import com.lingxi.code.inbox.InboxController
import com.lingxi.code.inbox.InboxRef
import org.json.JSONObject

private val Context.teamsDataStore: DataStore<Preferences> by preferencesDataStore(name = "teams")

/** What the Teams tab remembers on the device, per account: the selected team and the collapsed list sections of each team. */
internal class TeamsPrefs(private val store: DataStore<Preferences>) {
    private fun selectedKey(uid: String) = stringPreferencesKey("teams.selected.$uid")
    private fun collapsedKey(uid: String, teamId: String) = stringSetPreferencesKey("teams.collapsed.$uid.$teamId")
    suspend fun selected(uid: String): String? = store.data.first()[selectedKey(uid)]
    suspend fun setSelected(uid: String, teamId: String) { store.edit { it[selectedKey(uid)] = teamId } }
    suspend fun collapsed(uid: String, teamId: String): Set<String> = store.data.first()[collapsedKey(uid, teamId)] ?: emptySet()
    suspend fun setCollapsed(uid: String, teamId: String, sections: Set<String>) {
        store.edit { if (sections.isEmpty()) it.remove(collapsedKey(uid, teamId)) else it[collapsedKey(uid, teamId)] = sections }
    }
}

/** The one team of a friend chat (docs/FRIENDS-CLIENTS.md D9): the signed-in account and the pair team's synthesized summary. */
internal data class PairTeam(val uid: String, val summary: TeamSummary)

/**
 * The app-level Teams workspace (SPEC-mobile-team-bot-ui section 6.6): one per process, started by the Teams tab or by the
 * first read of [TeamsBadge.unread], stopped only by sign-out or an account change, never by a page closing.
 *
 * It composes what already existed and adds the app-level parts:
 * 1. [teamsModel]: the teams list, the selected team's members and invites, and the team commands.
 * 2. [messagingModel]: full messaging (directory, reads, signals, the open thread, command journal, Bots) of the selected team.
 * 3. The account inbox's projected unread state.
 * 4. The persisted selected team, collapsed sections and account-owned composer drafts.
 *
 * With a [pair] it is a friend chat's workspace instead (see [pinned]): only [messagingModel] runs, on the pair team. [teamsModel]
 * is never started, so nothing lists teams, selects one, watches the others or persists a selection.
 */
internal class TeamsWorkspace(
    context: Context,
    private val scope: CoroutineScope,
    private val auth: FirebaseAuth,
    private val db: FirebaseFirestore,
    private val prefs: TeamsPrefs,
    apiRoot: String = TEAMS_API_ROOT,
    private val pair: PairTeam? = null,
    private val delivery: TeamMessagingDelivery? = null,
) {
    val inbox = InboxController.get(context)
    val teamsModel = TeamsViewModel(scope, apiRoot, auth, db)
    private val idleMessaging = TeamMessagingModel(scope, File(context.noBackupFilesDir, "team-messages"), apiRoot, auth, db, inbox)
    var messagingModel = idleMessaging
        private set
    private var messagingJob: Job? = null
    private val mutableMessaging = MutableStateFlow(TeamMessagingState())
    /** Where a file being opened is written for the app that shows it; emptied before each open and when the account changes. */
    val openedFiles = File(context.cacheDir, TEAM_FILES_DIRECTORY)

    val teams: StateFlow<TeamsState> get() = teamsModel.state
    val messaging: StateFlow<TeamMessagingState> = mutableMessaging

    private val mutableCollapsed = MutableStateFlow<Set<String>>(emptySet())
    /** Collapsed list sections of the selected team ([SECTION_CHANNELS], [SECTION_DIRECT], [SECTION_BOTS]). */
    val collapsed: StateFlow<Set<String>> = mutableCollapsed

    val unreadByTeam = inbox.teamUnread

    private var started = false
    private var currentUid: String? = null
    private var startedTeam: TeamSummary? = null
    private var persistedSelection: String? = null
    private var autoSelecting = false
    private var wasRevoked = false
    private val drafts = androidx.compose.runtime.mutableStateMapOf<String, ComposerDraft>()
    private val loadedDrafts = mutableSetOf<String>()
    private val editedDrafts = mutableSetOf<String>()
    private val draftReadFailures = androidx.compose.runtime.mutableStateMapOf<String, Boolean>()
    private val draftStorage = sharedDraftStorage(inbox)
    private var draftAccountEpoch = 0L
    private var botEntryEpoch = 0L
    private val mutableDraftFiles = MutableStateFlow<Map<String, List<TeamDraftFile>>>(emptyMap())
    private val mutableFileRefusals = MutableStateFlow<Map<String, List<TeamFileRefusal>>>(emptyMap())
    /**
     * The files of unsent messages and what was last refused when files were chosen, by [draftKey]. Flows: an upload moves on while
     * its conversation is closed, and the composer shows where it stands when it is opened again.
     */
    val draftFiles: StateFlow<Map<String, List<TeamDraftFile>>> = mutableDraftFiles
    val fileRefusals: StateFlow<Map<String, List<TeamFileRefusal>>> = mutableFileRefusals
    /** The uploads in progress, by upload id. */
    private val uploads = mutableMapOf<String, Job>()
    private val retryFiles = TeamRetryFiles.shared(context.cacheDir)
    private val retrySources = mutableMapOf<String, Pair<TeamRetryFiles.Source, Job>>()

    fun start() {
        if (started) return
        started = true
        scope.launch {
            var online = inbox.state.value.online
            inbox.state.collect { state ->
                if (!online && state.online) messagingModel.networkRestored()
                online = state.online
            }
        }
        scope.launch(Dispatchers.IO) { openedFiles.deleteRecursively() }
        if (pair != null) {
            currentUid = pair.uid; startedTeam = pair.summary
            attachMessaging(pair.uid, pair.summary)
            return
        }
        teamsModel.start()
        scope.launch { teamsModel.state.collect { onTeams(it) } }
    }

    private fun attachMessaging(uid: String, team: TeamSummary) {
        detachMessaging()
        val model = delivery?.acquire(uid, team) ?: idleMessaging.also { it.start(uid, team) }
        messagingModel = model
        mutableMessaging.value = model.state.value
        messagingJob = scope.launch {
            model.state.collect {
                if (messagingModel === model) {
                    mutableMessaging.value = it
                    if (it.revoked) endUploads()
                    else if (mutableDraftFiles.value.isNotEmpty() && it.directoryReady && !it.directoryCached) {
                        val active = it.cache?.conversations.orEmpty().associateBy { row -> draftKey(row.id) }
                        for ((key, files) in mutableDraftFiles.value) {
                            val row = active[key]
                            // A missing row in a partial window says nothing about draft ownership.
                            if (row == null && it.directoryHasMore) {
                                model.moreConversations(all = true)
                                continue
                            }
                            val admission = row?.takeIf { value -> value.kind == "channel" }?.channelGeneration("user:$currentUid")
                            for (file in files) {
                                if (row == null || admission != file.channelGeneration) {
                                    uploads.remove(file.uploadId)?.cancel()
                                    releaseRetry(file.uploadId)
                                    dropFiles(key) { candidate -> candidate.uploadId == file.uploadId }
                                }
                            }
                        }
                    }
                    if (pair == null) onMessaging(it)
                }
            }
        }
    }

    private fun detachMessaging() {
        messagingJob?.cancel(); messagingJob = null
        val previous = messagingModel
        messagingModel = idleMessaging
        mutableMessaging.value = TeamMessagingState()
        if (previous === idleMessaging) previous.reset() else delivery?.release(previous)
    }

    // --- reacting to the models ----------------------------------------------------------------------

    private fun onTeams(state: TeamsState) {
        if (state.uid != currentUid) accountChanged(state.uid)
        val uid = state.uid ?: return
        val selected = state.teams.firstOrNull { it.id == state.selectedId }
        val running = startedTeam
        if (selected == null) {
            if (running != null) { botEntryEpoch++; endUploads(); detachMessaging(); startedTeam = null; mutableCollapsed.value = emptySet() }
        } else if (running?.id != selected.id || running.generation != selected.generation) {
            endUploads()
            botEntryEpoch++
            attachMessaging(uid, selected)
            startedTeam = selected
        }
        if (state.selectedId.isNotEmpty() && state.selectedId != persistedSelection) {
            persistedSelection = state.selectedId
            val teamId = state.selectedId
            scope.launch {
                prefs.setSelected(uid, teamId)
                val sections = prefs.collapsed(uid, teamId)
                if (teamsModel.state.value.selectedId == teamId) mutableCollapsed.value = sections
            }
        }
        if (state.loaded && state.selectedId.isEmpty() && state.loadError == null && !state.busy && state.teams.isNotEmpty() && !autoSelecting) {
            autoSelecting = true
            scope.launch {
                val saved = prefs.selected(uid)
                autoSelecting = false
                val now = teamsModel.state.value
                if (now.uid == uid && now.selectedId.isEmpty() && now.teams.isNotEmpty()) teamsModel.select((now.teams.firstOrNull { it.id == saved } ?: now.teams.first()).id)
            }
        }
    }

    private fun onMessaging(state: TeamMessagingState) {
        // Membership was revoked under us: the teams list is the authority on what is left.
        if (state.revoked && !wasRevoked) teamsModel.refresh()
        wasRevoked = state.revoked
    }

    private fun accountChanged(uid: String?) {
        botEntryEpoch++
        currentUid = uid; startedTeam = null; persistedSelection = null; autoSelecting = false; wasRevoked = false
        endUploads()
        detachMessaging()
        draftAccountEpoch++
        draftReadFailures.clear()
        drafts.clear(); loadedDrafts.clear(); editedDrafts.clear(); mutableCollapsed.value = emptySet()
        mutableDraftFiles.value = emptyMap(); mutableFileRefusals.value = emptyMap()
        scope.launch(Dispatchers.IO) { openedFiles.deleteRecursively() }
    }

    // --- what the screens call -----------------------------------------------------------------------

    /** Ends a friend chat's workspace: its listeners and its coroutines. The process workspace is never closed. */
    fun close() { botEntryEpoch++; endUploads(); detachMessaging(); scope.cancel() }

    fun selectTeam(teamId: String) { if (teamsModel.state.value.selectedId != teamId) teamsModel.select(teamId) }

    /** Opens a conversation's thread (its messages listener); "" closes it. */
    fun openConversation(conversationId: String) {
        messagingModel.select(conversationId)
        if (conversationId.isNotEmpty()) restoreDraft(conversationId)
    }

    /** The banner's Reconnect: ask again, restart what stopped, and let the SDK reconnect. */
    fun reconnect() {
        val uid = currentUid ?: return
        teamsModel.refresh()
        val state = messagingModel.state.value
        val team = startedTeam
        if (team != null && (state.revoked || state.error == "INVALID_DATA")) { endUploads(); messagingModel.start(uid, team) } else messagingModel.reconnect()
        delivery?.wake()
        inbox.retry()
    }

    fun toggleSection(section: String) {
        val uid = currentUid ?: return
        val teamId = teamsModel.state.value.selectedId.takeIf { it.isNotEmpty() } ?: return
        val next = mutableCollapsed.value.let { if (section in it) it - section else it + section }
        mutableCollapsed.value = next
        scope.launch { prefs.setCollapsed(uid, teamId, next) }
    }

    /** What a conversation's unsent state is kept under: the account, the team, its generation and the conversation. */
    fun draftKey(conversationId: String) = teamDraftName(currentUid, startedTeam?.id, startedTeam?.generation ?: 0, conversationId)
    fun draft(conversationId: String): ComposerDraft = drafts[draftKey(conversationId)] ?: ComposerDraft()
    fun setDraft(conversationId: String, draft: ComposerDraft) {
        val owner = currentUid ?: return
        val key = draftKey(conversationId)
        editedDrafts.add(key)
        if (draft == ComposerDraft()) drafts.remove(key) else drafts[key] = draft
        draftReadFailures.remove(key)
        draftStorage.submit(TeamDraftPersistence.Key(owner, key), draft)
    }

    fun draftFailure(key: String): DraftStorageFailure? {
        val owner = currentUid ?: return null
        return when {
            draftStorage.failed(TeamDraftPersistence.Key(owner, key)) -> DraftStorageFailure.Write
            draftReadFailures[key] == true -> DraftStorageFailure.Read
            else -> null
        }
    }

    fun retryDraft(conversationId: String, key: String) {
        val owner = currentUid ?: return
        if (draftKey(conversationId) != key) return
        when (draftFailure(key)) {
            DraftStorageFailure.Read -> restoreDraft(conversationId)
            DraftStorageFailure.Write -> draftStorage.retry(TeamDraftPersistence.Key(owner, key))
            null -> Unit
        }
    }

    private fun restoreDraft(conversationId: String) {
        val owner = currentUid ?: return
        val epoch = draftAccountEpoch
        val key = draftKey(conversationId)
        if (key in editedDrafts || !loadedDrafts.add(key)) return
        draftReadFailures.remove(key)
        scope.launch {
            val result = draftStorage.read(TeamDraftPersistence.Key(owner, key))
            if (epoch != draftAccountEpoch || currentUid != owner || key in editedDrafts) return@launch
            result.onSuccess { restored ->
                if (restored != null && restored != ComposerDraft()) drafts[key] = restored
            }.onFailure {
                loadedDrafts.remove(key)
                draftReadFailures[key] = true
            }
        }
    }

    /** Freeze the identity before asynchronous conversation creation; changing away and back invalidates it too. */
    fun botEntryContext(uid: String): TeamBotEntryContext? {
        val team = startedTeam ?: return null
        if (uid != currentUid || auth.currentUser?.uid != uid) return null
        if (pair != null) return TeamBotEntry.friendContext(pair, uid, team, messagingModel.state.value, botEntryEpoch)
        val state = teamsModel.state.value
        if (state.uid != uid || state.selectedId != team.id) return null
        return TeamBotEntryContext(uid, team.id, team.generation, botEntryEpoch)
    }

    fun seedBotExample(context: TeamBotEntryContext, conversationId: String, example: String) {
        val key = draftKey(conversationId)
        val edited = key in editedDrafts
        scope.launch {
            val seed = TeamBotEntry.exampleDraft(example, read = {
                draftStorage.read(TeamDraftPersistence.Key(context.uid, key))
            }) {
                context == botEntryContext(context.uid) && key == draftKey(conversationId) &&
                    (edited || key !in editedDrafts) && draftFailure(key) == null &&
                    TeamBotEntry.canSeed(draft(conversationId), !mutableDraftFiles.value[key].isNullOrEmpty(), example)
            }
            if (seed != null) setDraft(conversationId, seed)
        }
    }

    /** Return a failed message to an empty composer. The failed journal item remains until the person discards it. */
    suspend fun restoreFailedDraft(conversationId: String, intent: JSONObject): Boolean {
        val model = messagingModel
        val key = draftKey(conversationId)
        val draft = recoverChannelDraft(intent) ?: return false
        fun canRestore() = messagingModel === model && draftKey(conversationId) == key &&
            model.state.value.selected == conversationId && this.draft(conversationId) == ComposerDraft() &&
            mutableDraftFiles.value[key].orEmpty().isEmpty()
        if (!canRestore()) return false
        val files = model.recoverChannelFiles(conversationId, intent)
        if (!canRestore()) return false
        setDraft(conversationId, draft)
        if (files.isNotEmpty()) addFiles(conversationId, files)
        return true
    }

    // --- files of an unsent message --------------------------------------------------------------------

    /**
     * Adds chosen files to a conversation's unsent message and starts uploading the ones it takes; the others are kept as refusals
     * with the reason for each. An upload reports to the draft it was started for and to no other: one of another conversation, team
     * or account never sees it.
     */
    fun addFiles(conversationId: String, chosen: List<TeamChosenFile>) {
        if (!started || conversationId.isEmpty() || messagingModel.state.value.selected != conversationId) return
        val key = draftKey(conversationId)
        val conversation = messagingModel.state.value.cache?.conversations?.firstOrNull { it.id == conversationId } ?: return
        val admission = conversation.channelGeneration("user:$currentUid").takeIf { conversation.kind == "channel" }
        if (admission != null && admission <= 0L) return
        val prepared = TeamAttachments.Preparation(mutableDraftFiles.value[key].orEmpty().map { it.byteLength })
        chosen.forEach(prepared::add)
        val refused = mutableListOf<TeamFileRefusal>()
        for (item in prepared.files) {
            val name = TeamAttachments.name(item.name)
            if (item.error != null) {
                refused += TeamFileRefusal(name, item.error, item.sourceSize)
                continue
            }
            val mime = TeamAttachments.type(item.name, item.type) ?: continue
            val file = TeamDraftFile(java.util.UUID.randomUUID().toString(), name, mime, item.bytes.size,
                voicePreview = item.bytes.takeIf { mime == "audio/wav" }, channelGeneration = admission, voiceMessage = item.voiceMessage)
            mutableDraftFiles.update { it + (key to it[key].orEmpty() + file) }
            startUpload(key, conversationId, file, item.bytes)
        }
        mutableFileRefusals.update { if (refused.isEmpty()) it - key else it + (key to refused) }
    }

    fun retryFile(conversationId: String, uploadId: String) {
        val key = draftKey(conversationId)
        val file = mutableDraftFiles.value[key]?.find { it.uploadId == uploadId && it.retryable } ?: return
        if (uploads.containsKey(uploadId)) return
        val (source, expiry) = retrySources.remove(uploadId) ?: return
        expiry.cancel()
        updateFile(key, uploadId) { it.copy(state = TeamDraftFile.State.Uploading, error = null, retryable = false) }
        startUpload(key, conversationId, file, null, source)
    }

    private fun releaseRetry(id: String) {
        val (source, expiry) = retrySources.remove(id) ?: return
        expiry.cancel()
        draftWrites.launch(Dispatchers.IO) { source.delete() }
    }

    private fun keepRetry(key: String, id: String, source: TeamRetryFiles.Source) {
        val expiry = scope.launch {
            delay(24 * 60 * 60_000L)
            if (retrySources[id]?.first !== source) return@launch
            retrySources.remove(id)
            updateFile(key, id) { it.copy(error = "UPLOAD_EXPIRED", retryable = false) }
            withContext(NonCancellable + Dispatchers.IO) { source.delete() }
        }
        retrySources[id] = source to expiry
    }

    private fun startUpload(key: String, conversationId: String, file: TeamDraftFile, initial: ByteArray?,
                            retry: TeamRetryFiles.Source? = null) {
        val id = file.uploadId
        val model = messagingModel
        lateinit var job: Job
        job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            var source = retry
            var kept = false
            try {
                val bytes = initial ?: withContext(Dispatchers.IO) {
                    try { checkNotNull(retry).read(key, id, file.byteLength) }
                    catch (_: java.io.IOException) { throw TeamMessageFailure("UPLOAD_EXPIRED") }
                }
                if (messagingModel !== model || draftKey(conversationId) != key || model.state.value.revoked) return@launch
                model.upload(conversationId, id, file.name, file.mime, bytes, file.channelGeneration, voiceMessage = file.voiceMessage) { sent -> updateFile(key, id) { it.copy(sent = sent) } }
                if (file.channelGeneration != null && source == null) {
                    withContext(NonCancellable + Dispatchers.IO) { source = retryFiles.save(key, id, bytes) }
                }
                currentCoroutineContext().ensureActive()
                if (messagingModel !== model || draftKey(conversationId) != key || model.state.value.revoked ||
                    mutableDraftFiles.value[key]?.none { it.uploadId == id } != false) return@launch
                kept = file.channelGeneration != null
                updateFile(key, id) { it.copy(state = TeamDraftFile.State.Ready, sent = it.byteLength, source = if (kept) source else null,
                    voicePreview = bytes.takeIf { file.mime == "audio/wav" }) }
            } catch (error: kotlinx.coroutines.CancellationException) {
                throw error
            } catch (error: Exception) {
                var code = (error as? TeamMessageFailure)?.code
                if (!TeamAttachments.isFinal(code.orEmpty())) {
                    if (source == null && initial != null) {
                        try {
                            withContext(NonCancellable + Dispatchers.IO) { source = retryFiles.save(key, id, initial) }
                        } catch (failure: Exception) {
                            code = (failure as? TeamMessageFailure)?.code ?: "ATTACHMENT_UNREADABLE"
                        }
                    }
                    currentCoroutineContext().ensureActive()
                    val row = model.state.value.cache?.conversations?.firstOrNull { it.id == conversationId }
                    val admission = row?.takeIf { it.kind == "channel" }?.channelGeneration("user:$currentUid")
                    val unresolved = row == null && model.state.value.directoryHasMore
                    if (source != null && (unresolved || row != null && admission == file.channelGeneration) &&
                        messagingModel === model && draftKey(conversationId) == key && !model.state.value.revoked) {
                        keepRetry(key, id, checkNotNull(source))
                        kept = true
                    }
                }
                updateFile(key, id) { it.copy(state = TeamDraftFile.State.Failed, error = code ?: "UPLOAD_FAILED",
                    retryable = kept, voicePreview = null) }
            } finally {
                if (!kept) source?.let { saved -> withContext(NonCancellable + Dispatchers.IO) { saved.delete() } }
                if (uploads[id] === job) uploads.remove(id)
            }
        }
        uploads[id] = job
        job.start()
    }

    private fun updateFile(key: String, uploadId: String, change: (TeamDraftFile) -> TeamDraftFile) {
        mutableDraftFiles.update { all -> all[key]?.let { files -> all + (key to files.map { if (it.uploadId == uploadId) change(it) else it }) } ?: all }
    }

    private fun dropFiles(key: String, drop: (TeamDraftFile) -> Boolean) {
        val released = mutableDraftFiles.value[key].orEmpty().filter(drop).mapNotNull { it.source }
        if (released.isNotEmpty()) draftWrites.launch(Dispatchers.IO) { released.forEach { it.delete() } }
        mutableDraftFiles.update { all -> all[key]?.filterNot(drop)?.let { kept -> if (kept.isEmpty()) all - key else all + (key to kept) } ?: all }
    }

    /** Takes a file out of an unsent message and gives its upload up. */
    fun removeFile(conversationId: String, uploadId: String) {
        val key = draftKey(conversationId)
        if (mutableDraftFiles.value[key]?.none { it.uploadId == uploadId } != false) return
        dropFiles(key) { it.uploadId == uploadId }
        releaseRetry(uploadId)
        val running = uploads.remove(uploadId)
        val model = messagingModel
        running?.cancel()
        scope.launch { running?.join(); model.cancelUpload(uploadId) }
    }

    fun dismissRefusals(conversationId: String) { mutableFileRefusals.update { it - draftKey(conversationId) } }

    /** The files a message was sent with leave the draft; they are the message's now. */
    fun filesSent(conversationId: String, uploadIds: List<String>) = dropFiles(draftKey(conversationId)) { it.uploadId in uploadIds }

    /** Unqueued originals belong only to this live workspace. Queued files are owned by its journal. */
    private fun endUploads() {
        uploads.values.toList().forEach { it.cancel() }; uploads.clear()
        retrySources.keys.toList().forEach(::releaseRetry)
        mutableDraftFiles.value.keys.forEach { key -> dropFiles(key) { true } }
        mutableFileRefusals.value = emptyMap()
    }

    companion object {
        private val draftWrites = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        private var persistence: TeamDraftPersistence? = null

        @Synchronized
        private fun sharedDraftStorage(inbox: InboxController): TeamDraftPersistence =
            persistence ?: TeamDraftPersistence(
                draftWrites,
                load = { key -> withContext(Dispatchers.IO) {
                    inbox.store.value(key.owner, "draft:${key.name}")?.let { ComposerDraft.parse(JSONObject(it)) }
                } },
                save = { key, draft -> withContext(Dispatchers.IO) {
                    val value = draft.takeUnless { it == ComposerDraft() }?.json()?.toString()
                    inbox.store.setValue(key.owner, "draft:${key.name}", value)
                } },
            ).also { persistence = it }

        @Composable
        fun inboxDraftPreview(controller: InboxController, uid: String, ref: InboxRef): String? = key(controller, uid, ref) {
            produceState<String?>(null) {
                if (controller.state.value.uid == uid) {
                    sharedDraftStorage(controller).observeInboxPreview(uid, ref) { preview ->
                        value = preview.takeIf { controller.state.value.uid == uid }
                    }
                }
            }.value
        }

        /** Under the cache directory; the app's file provider shares it (`res/xml/file_paths.xml`). */
        const val TEAM_FILES_DIRECTORY = "team-files"
        const val SECTION_CHANNELS = "channels"
        const val SECTION_DIRECT = "direct"
        const val SECTION_BOTS = "bots"

        @Volatile private var instance: TeamsWorkspace? = null
        @Volatile private var deliveryInstance: TeamMessagingDelivery? = null

        fun wakeDelivery(context: Context) { teamDelivery(context.applicationContext).wake() }

        private fun teamDelivery(context: Context): TeamMessagingDelivery = deliveryInstance ?: synchronized(this) {
            deliveryInstance ?: TeamMessagingDelivery(
                CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
                File(context.noBackupFilesDir, "team-messages"), FirebaseAuth.getInstance(), FirebaseFirestore.getInstance(),
                InboxController.get(context.applicationContext),
            ).also {
                deliveryInstance = it
                // MainActivity wakes delivery even if the person never opens Teams after a restart.
                val scratch = TeamRetryFiles.shared(context.cacheDir)
                draftWrites.launch(Dispatchers.IO) { scratch.prepare() }
            }
        }

        /**
         * The workspace of one friendship's chat (D9), pinned to its pair team so the Teams tab's workspace never sees that team. The
         * caller starts it and [close]s it; it makes no `GET /v1/teams` and no team-detail call.
         */
        fun pinned(context: Context, pair: PairTeam): TeamsWorkspace = TeamsWorkspace(
            context.applicationContext, CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
            FirebaseAuth.getInstance(), FirebaseFirestore.getInstance(), TeamsPrefs(context.applicationContext.teamsDataStore), pair = pair, delivery = teamDelivery(context),
        )

        /** The process-wide workspace, started on first use. */
        fun get(context: Context): TeamsWorkspace = instance ?: synchronized(this) {
            instance ?: TeamsWorkspace(
                context.applicationContext, CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
                FirebaseAuth.getInstance(), FirebaseFirestore.getInstance(), TeamsPrefs(context.applicationContext.teamsDataStore), delivery = teamDelivery(context),
            ).also { instance = it; it.start() }
        }
    }
}


/** An account owns one delivery lease holder per Team membership, including visited friend pairs. */
internal class TeamMessagingDelivery(
    private val scope: CoroutineScope,
    private val storage: File,
    private val auth: FirebaseAuth,
    private val db: FirebaseFirestore,
    private val inbox: InboxController,
    private val apiRoot: String = TEAMS_API_ROOT,
) {
    private data class Key(val uid: String, val teamId: String, val generation: Long)
    private data class Entry(val model: TeamMessagingModel, var views: Int)
    private val entries = mutableMapOf<Key, Entry>()
    private val journal = TeamCommandStorage(storage)
    private var scannedUid: String? = null
    private var scanningUid: String? = null
    private var scan: Job? = null

    init {
        scope.launch(Dispatchers.IO) { journal.pruneDraftFiles() }
        auth.addAuthStateListener { credentials ->
            val active = credentials.currentUser?.uid
            val expired = entries.filterKeys { it.uid != active }.values.toList()
            entries.keys.removeAll { it.uid != active }
            expired.forEach { it.model.endAccountDelivery() }
            discover(active)
        }
    }

    private fun discover(uid: String?) {
        if (uid != null && (uid == scannedUid || uid == scanningUid && scan?.isActive == true)) return
        scan?.cancel()
        scannedUid = null
        scanningUid = uid
        if (uid == null) return
        scan = scope.launch {
            var retry: List<File>? = null
            var delayMs = 1_000L
            while (auth.currentUser?.uid == uid) {
                val result = kotlinx.coroutines.withContext(Dispatchers.IO) { journal.scanPending(uid, retry) }
                if (auth.currentUser?.uid != uid || scanningUid != uid) return@launch
                for (item in result.pending) {
                    val key = Key(uid, item.teamId, item.generation)
                    if (key in entries) continue
                    val entry = Entry(TeamMessagingModel(scope, storage, apiRoot, auth, db, inbox), 0)
                    entries[key] = entry
                    entry.model.startDelivery(uid, item.teamId, item.generation) { retire(key, entry) }
                }
                if (result.failed?.isEmpty() == true) {
                    scannedUid = uid
                    return@launch
                }
                retry = result.failed
                kotlinx.coroutines.delay(delayMs)
                delayMs = minOf(delayMs * 2, 60_000L)
            }
        }
    }

    private fun retire(key: Key, entry: Entry) {
        if (entries[key] === entry && entry.views == 0) {
            entries.remove(key)
            entry.model.reset()
        }
    }

    fun acquire(uid: String, team: TeamSummary): TeamMessagingModel {
        val key = Key(uid, team.id, team.generation)
        val existing = entries[key]
        if (existing != null) {
            if (existing.views++ == 0) existing.model.reattachView(uid, team)
            return existing.model
        }
        val model = TeamMessagingModel(scope, storage, apiRoot, auth, db, inbox)
        entries[key] = Entry(model, 1)
        model.start(uid, team)
        return model
    }

    fun release(model: TeamMessagingModel) {
        val (key, entry) = entries.entries.firstOrNull { it.value.model === model } ?: return
        if (--entry.views != 0) return
        model.detachView { retire(key, entry) }
    }

    fun wake() {
        discover(auth.currentUser?.uid)
        entries.values.toList().forEach { it.model.refresh() }
    }
}
