package com.lingxi.code.teams

import com.lingxi.code.safety.SharingConsent
import com.lingxi.code.safety.SharingTarget

import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.Timestamp
import com.google.firebase.firestore.FirebaseFirestore
import com.lingxi.code.push.AccountFirestoreCache
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.EventListener
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.Source
import com.lingxi.code.inbox.InboxController
import com.lingxi.code.inbox.InboxItem
import com.lingxi.code.inbox.InboxOperation
import com.lingxi.code.inbox.InboxRef
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Base64
import java.util.UUID

// Journal metadata only, stripped before wire contract validation.
private const val LOCAL_AI_GRANT = "localAiGrant"

internal fun permanentSafetyFailure(code: String) = code == "CONTENT_BLOCKED" || code == "AI_CONSENT_REQUIRED"

private const val DIRECTORY_LIMIT = 50L

internal data class TeamOutboxRow(val intent: JSONObject, val acknowledged: Boolean)

internal fun outboxPayload(intent: JSONObject): JSONObject = intent.optJSONObject("payload") ?: intent
private val recoverableChannelErrors = setOf("CHANNEL_MODE_CHANGED", "STALE_CHANNEL_MEMBERSHIP", "CHANNEL_POST_REQUIRED", "CHANNEL_POSTING_DENIED", "BOT_MAINTAINER_CHANGED")

internal fun recoverChannelDraft(intent: JSONObject): ComposerDraft? {
    val payload = outboxPayload(intent)
    if (intent.optString("action") == "answerWait" || payload.has("waitId")) return null
    val error = intent.optString("error")
    val removedChannel = error == "CONVERSATION_REQUIRED" && payload.optLong("channelGeneration") > 0
    if (!removedChannel && error !in recoverableChannelErrors) return null
    val text = payload.optString("text")
    if (text.isEmpty() && payload.optJSONArray("attachments") == null) return null
    return ComposerDraft(text = text, targets = payload.optJSONArray("targets")?.strings().orEmpty().toSet(),
        mentionEntities = TeamMentionEntity.parse(payload.optJSONArray("mentionEntities"), text),
        formats = TeamMessageFormat.parse(payload.optJSONArray("formats"), text))
}

internal fun canRetryChannelMode(intent: JSONObject, currentMode: String, currentAdmission: Long): Boolean {
    val payload = outboxPayload(intent)
    val oldMode = payload.stringOrNull("channelMode")
    return intent.optString("error") == "CHANNEL_MODE_CHANGED" && createsMessage(intent) &&
        payload.stringOrNull("replyTo") == null && oldMode != null && oldMode != currentMode &&
        currentAdmission > 0 && payload.optLong("channelGeneration") == currentAdmission
}

internal fun retryChannelModeIntent(intent: JSONObject, mode: String, changeId: String, messageId: String): JSONObject =
    JSONObject(intent.toString()).also { next ->
        val payload = outboxPayload(next)
        payload.put("channelMode", mode).put("changeId", changeId).put("messageId", messageId)
        if (next.has("schemaVersion")) next.put("commandId", changeId)
        next.remove("leaseUntil")
        next.remove("attempted")
        next.remove("error")
    }

private val lostTeamSession = setOf("MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED")

private fun createsMessage(intent: JSONObject): Boolean = when (intent.optString("action")) {
    "mutate" -> outboxPayload(intent).optString("operation") == "create"
    "submit", "answerWait" -> true
    else -> false
}

/**
 * [offline] = the SDK serves the directory or the open thread from its cache, or an HTTP step failed; [directoryCached] is the
 * directory snapshot alone and [directoryReady] says the first one has arrived. [readsReady] means the open thread's
 * private read document is known, including a server-confirmed missing document. [botsLoaded] / [botsFailed] feed `composerLock`.
 */
internal data class TeamMessagingState(val cache: TeamMessageCache? = null, val selected: String = "", val offline: Boolean = true, val error: String = "", val revoked: Boolean = false, val submitting: Boolean = false, val bots: List<TeamBotCard> = emptyList(), val tasks: List<TeamTask> = emptyList(), val artifact: TeamArtifact? = null,
    val directoryCached: Boolean = true, val directoryReady: Boolean = false, val readsReady: Boolean = false, val botsLoaded: Boolean = false, val botsFailed: Boolean = false,
    /** Counts the service's Bot change signals (a Bot, its tasks or its shared list changed). An open list reads itself again on each. */
    val botSignals: Long = 0, val loadingHistory: Boolean = false,
    /** Why the Bot of a Bot DM stayed silent, by task: the rows of the Bot's auto-reply log, read for the person who maintains the Bot and for nobody else ([TeamMessagingModel.loadTriageReasons]). */
    val triageReasons: Map<String, TeamTriageItem> = emptyMap(),
    val directoryReads: Map<String, TeamDirectoryRead> = emptyMap(), val directoryReadEpoch: Long = -1,
    val directoryHasMore: Boolean = false, val directoryLoading: Boolean = false, val directoryLookup: String? = null,
    val messageEchoes: Map<String, List<JSONObject>> = emptyMap()) {
    fun authorizedDirectoryReads(signals: com.lingxi.code.inbox.InboxSignalRevisions?): Map<String, TeamDirectoryRead> =
        if (!directoryCached && signals?.epoch == directoryReadEpoch) directoryReads else emptyMap()

    fun visibleOutbox(conversationId: String): List<TeamOutboxRow> {
        val waiting = messageEchoes[conversationId].orEmpty()
        val queued = cache?.outbox.orEmpty().filter { outboxPayload(it).optString("conversationId") == conversationId }
        if (waiting.isEmpty() && queued.isEmpty()) return emptyList()
        val confirmed = cache?.threads?.get(conversationId)?.messages.orEmpty()
            .filter { it.authorKind == "user" && it.authorUid == cache?.uid }.mapTo(mutableSetOf()) { it.id }
        val accepted = waiting.mapTo(mutableSetOf()) { outboxPayload(it).optString("changeId") }
        return buildList {
            for (intent in waiting) {
                if (outboxPayload(intent).optString("messageId") !in confirmed) add(TeamOutboxRow(intent, acknowledged = true))
            }
            for (intent in queued) {
                val payload = outboxPayload(intent)
                if (payload.optString("changeId") in accepted) continue
                if (createsMessage(intent) && !intent.has("error") && payload.optString("messageId") in confirmed) continue
                add(TeamOutboxRow(intent, acknowledged = false))
            }
        }
    }

    fun confirmOutbox(conversationId: String, messages: List<TeamMessage>, uid: String): TeamMessagingState {
        val waiting = messageEchoes[conversationId] ?: return this
        val confirmed = messages.filter { it.authorKind == "user" && it.authorUid == uid }.mapTo(mutableSetOf()) { it.id }
        val remaining = waiting.filterNot { outboxPayload(it).optString("messageId") in confirmed }
        if (remaining.size == waiting.size) return this
        return copy(messageEchoes = if (remaining.isEmpty()) messageEchoes - conversationId else messageEchoes + (conversationId to remaining))
    }
}
/**
 * The selected team's full messaging: directory, reads, signals, the open thread, the HTTP command journal and the Bot
 * cards and runs. Owned by [TeamsWorkspace], which starts and stops it; [scope] runs on the main thread.
 */
internal class TeamMessagingModel @JvmOverloads constructor(private val scope: CoroutineScope, storageDirectory: File, private val apiRoot: String = TEAMS_API_ROOT, private val auth: FirebaseAuth = FirebaseAuth.getInstance(), private val db: FirebaseFirestore = FirebaseFirestore.getInstance(), private val inbox: InboxController? = null) {
    private data class VisualizationCard(val conversation: String, val message: String, val version: String)
    private data class VisualizationLease(val expiresAt: Long, val results: Map<VisualizationCard, Boolean>)
    private class Watch {
        var registration: ListenerRegistration? = null
        var retry: Job? = null
        var attempt = 0L
        var delayMs = 1_000L
        var failed = false

        fun detach() {
            attempt++
            retry?.cancel(); retry = null
            registration?.remove(); registration = null
        }

        fun reset() {
            detach()
            delayMs = 1_000L
            failed = false
        }
    }
    private val visibleVisualizations = mutableMapOf<VisualizationCard, Int>()
    private val visualizationLeases = mutableMapOf<String, VisualizationLease>()
    private val visualizationChecks = Mutex()
    private val storage = TeamCommandStorage(storageDirectory)
    private val acceptedOutbox = mutableSetOf<String>()
    private val mutable = MutableStateFlow(TeamMessagingState())
    val state = mutable.asStateFlow()
    private val dataAccessRevision = MutableStateFlow(0L)
    val dataPermissionsRevision = dataAccessRevision.asStateFlow()
    /** The signed-in member this model reads for. */
    var uid = ""
        private set
    private var teamId = ""
    private var generation = 0L
    private var active = false
    private var lifecycle = 0L
    private var viewAttached = false
    private var pendingOperations = 0
    private var onDeliveryIdle: (() -> Unit)? = null
    private var running = false
    private var again = false
    private var artifactNeedsValidation = false
    private var job: Job? = null
    private var retry: Job? = null
    private var retryDelay = 1000L
    private var retryViewerRefresh = false
    private var deadline: Job? = null
    private val readWatch = Watch()
    private var historyJob: Job? = null
    private var historyChanges: MutableMap<String, TeamMessage>? = null
    private var syncJob: Job? = null
    private var changeRetry: Job? = null
    private var changeRetryDelay = 1_000L
    private var changeFailure: String? = null
    private var lastChange = 0L
    private var selectionEpoch = 0L
    private val memberWatch = Watch()
    private val signalWatch = Watch()
    private var membershipReady = false
    private var directoryCached = true
    // Multiple teams can share one delivery scope. Keep their two recovery
    // triggers independent and replace repeat requests for the same trigger.
    private val directoryRecovery = Any()
    private val networkRecovery = Any()
    private var directoryEpoch = 0L
    private var messagesCached = true
    private var submissionFailure: String? = null
    private var needsAuthoritativeHistory = true
    private var botsDirty = true
    /** The tasks whose reason was already looked for, found or not: a task is looked for once. */
    private val triageLooked = mutableSetOf<String>()
    private val authListener = FirebaseAuth.AuthStateListener { if (active && it.currentUser?.uid != uid) invalidate() }
    fun start(uid: String, team: TeamSummary) = startDelivery(uid, team.id, team.generation, null)

    fun startDelivery(uid: String, teamId: String, generation: Long, whenIdle: (() -> Unit)?) {
        stop(); active = true; viewAttached = whenIdle == null; lifecycle++; this.uid = uid; this.teamId = teamId; this.generation = generation
        AccountFirestoreCache.observe(db, this, { it.detachCache() }) { it.rebindCache() }
        onDeliveryIdle = whenIdle
        botsDirty = true; directoryCached = true; messagesCached = true; triageLooked.clear()
        mutable.value = TeamMessagingState()
        if (viewAttached) auth.addAuthStateListener(authListener)
        val life = lifecycle
        mutable.update { it.copy(cache = TeamMessageCache(uid, teamId, generation)) }
        listenMember(life)
        scope.launch { try { reload(life); refresh() } catch (error: Exception) { if (active && lifecycle == life) mutable.update { it.copy(error = "STORAGE_FAILED") } } }
    }

    /** Keep the journal worker alive when its screen closes, releasing every Firestore view subscription. */
    fun detachView(onIdle: () -> Unit) {
        if (!active) { onIdle(); return }
        viewAttached = false
        onDeliveryIdle = onIdle
        deadline?.cancel(); deadline = null
        resetDirectory(); readWatch.reset(); memberWatch.reset(); signalWatch.reset()
        historyJob?.cancel(); historyJob = null; historyChanges = null
        syncJob?.cancel(); syncJob = null; resetChangeRetry()
        membershipReady = false
        selectionEpoch++
        visualizationLeases.clear(); visibleVisualizations.clear(); triageLooked.clear()
        directoryCached = true
        directoryEpoch++
        needsAuthoritativeHistory = true
        messagesCached = true
        lastChange = 0
        mutable.update { current ->
            TeamMessagingState(cache = current.cache?.copy(conversations = emptyList(), threads = emptyMap()),
                messageEchoes = current.messageEchoes)
        }
        auth.removeAuthStateListener(authListener)
        refresh()
    }

    fun reattachView(uid: String, team: TeamSummary) {
        if (!active) { start(uid, team); return }
        onDeliveryIdle = null
        viewAttached = true
        botsDirty = true
        auth.addAuthStateListener(authListener)
        listenMember(lifecycle)
        refresh()
    }

    fun endAccountDelivery() = invalidate()

    private fun maybeRetireDelivery() {
        if (active && !viewAttached && !running && pendingOperations == 0 && !hasPendingDelivery()) onDeliveryIdle?.invoke()
    }

    private fun hasPendingDelivery(): Boolean = mutable.value.cache?.hasPendingDelivery() == true

    private fun listenMember(life: Long) {
        if (!viewAttached) return
        val member = AccountFirestoreCache.resolve(db).collection("teams").document(teamId).collection("members").document(uid)
        attachWatch(memberWatch, { sessionCurrent(life) }, { member.addSnapshotListener(MetadataChanges.INCLUDE, it) },
            { it.metadata.isFromCache }, onFailure = {
                // Recheck the membership generation before reading the directory or selected thread again.
                resetDirectory(preserveTargets = true); signalWatch.reset(); readWatch.reset()
                markDirectoryCached()
                mutable.update { it.copy(readsReady = false) }
            }) { snapshot, cached ->
            if (snapshot.getLong("generation") == generation) {
                membershipReady = true
                if (!memberWatch.failed) listenTeam(life)
            } else if (membershipReady || !cached) invalidate()
        }
    }

    private fun listenTeam(life: Long, manual: Boolean = false) {
        if (!teamWatchCurrent(life)) return
        if (manual || !directoryWatch.failed) listenDirectory(life, manual)
        if (manual || !signalWatch.failed) listenSignals(life)
    }

    private class DirectoryPage(val after: String? = null) {
        val watch = Watch()
        var rows: List<TeamMessageConversation> = emptyList()
        var cached = true
        var received = false
        var next: String? = null
    }

    private val directoryPages = mutableListOf(DirectoryPage())
    private val directoryWatch get() = directoryPages.first().watch
    private var recentPage: DirectoryPage? = null
    private var recentIndexAvailable = true
    private val exactPages = mutableMapOf<String, DirectoryPage>()
    private var directoryTarget: String? = null
    private var wantedPages = 1
    private var onDirectoryComplete: ((TeamMessagingState) -> Unit)? = null

    private fun resetDirectory(preserveTargets: Boolean = false) {
        directoryPages.forEach { it.watch.reset() }
        directoryPages.clear()
        directoryPages.add(DirectoryPage())
        recentPage?.watch?.reset()
        recentPage = null
        recentIndexAvailable = true
        exactPages.values.forEach { it.watch.reset() }
        exactPages.clear()
        if (!preserveTargets) {
            wantedPages = 1
            directoryTarget = null
            onDirectoryComplete = null
        }
    }

    /** Only explicit browsing, search and operations that require proving absence request further pages. */
    fun moreConversations(all: Boolean = false) {
        if (!viewAttached) return
        wantedPages = if (all) Int.MAX_VALUE else maxOf(wantedPages, directoryPages.size + 1)
        if (teamWatchCurrent(lifecycle)) listenDirectory(lifecycle)
    }

    fun withCompleteDirectory(action: (TeamMessagingState) -> Unit) {
        if (!viewAttached) return
        val current = mutable.value
        if (current.directoryReady && !current.directoryHasMore && !current.directoryCached) action(current)
        else {
            onDirectoryComplete = action
            moreConversations(all = true)
        }
    }

    /** A pending invitation or link must not open a chat before its member-filtered lookup succeeds. */
    fun watchDirectoryTarget(id: String?) {
        if (directoryTarget == id) return
        directoryTarget = id
        if (teamWatchCurrent(lifecycle)) listenDirectory(lifecycle)
    }

    private fun listenDirectory(life: Long, manual: Boolean = false) {
        if (!teamWatchCurrent(life)) return
        val memberRows = AccountFirestoreCache.resolve(db).collection("teams").document(teamId).collection("conversations").whereArrayContains("memberUids", uid)
        val first = directoryPages.first()
        fun watch(page: DirectoryPage, query: Query, recent: Boolean = false) {
            if (page.watch.registration != null || (!manual && page.watch.failed)) return
            attachWatch(page.watch, { teamWatchCurrent(life) }, { query.addSnapshotListener(MetadataChanges.INCLUDE, it) },
                { it.metadata.isFromCache }, onFailure = {
                    page.cached = true
                    page.received = false
                    markDirectoryCached()
                }, onIndexMissing = if (!recent) null else ({
                    recentIndexAvailable = false
                    recentPage = null
                    listenDirectory(life)
                })) { snapshot, cached ->
                if (!page.received && cached && (page.rows.isNotEmpty() || page === first && mutable.value.directoryReady)) return@attachWatch
                try {
                    val docs = snapshot.documents
                    val changed = snapshot.documentChanges.mapTo(mutableSetOf()) { it.document.id }
                    val previous = page.rows.associateBy { it.id }
                    page.rows = docs.map { doc ->
                        val old = previous[doc.id]
                        if (page.received && old != null && doc.id !in changed) old
                        else TeamMessageConversation.fromDocument(doc.id, doc.data.orEmpty(), 0, ::firestoreMillis)
                    }.filter { it.kind != "dm" || teamId.startsWith("f_") && it.id == com.lingxi.code.friends.FriendsLogic.CHAT_CONVERSATION_ID }
                    page.next = docs.lastOrNull()?.id?.takeIf { docs.size == DIRECTORY_LIMIT.toInt() }
                    page.received = true
                    page.cached = cached
                    listenDirectory(life)
                } catch (_: TeamMessageFailure) {
                    invalidData()
                } catch (_: Exception) {
                    mutable.update { it.copy(error = "INVALID_MESSAGE_SNAPSHOT") }
                }
            }
        }

        watch(first, memberRows.limit(DIRECTORY_LIMIT))
        if (!first.received) return
        // Rebuild only downstream windows when an insertion or removal moves an ID boundary.
        var index = 1
        while (index < directoryPages.size) {
            val prior = directoryPages[index - 1]
            if (prior.received && prior.next != directoryPages[index].after) {
                while (directoryPages.size > index) directoryPages.removeAt(directoryPages.lastIndex).watch.reset()
                break
            }
            index++
        }
        val last = directoryPages.last()
        val cursor = last.next
        if (last.received && cursor != null && directoryPages.size < wantedPages) directoryPages.add(DirectoryPage(cursor))
        for (page in directoryPages.drop(1)) {
            if (page.watch.registration == null) watch(page, memberRows.orderBy(FieldPath.documentId()).startAfter(checkNotNull(page.after)).limit(DIRECTORY_LIMIT))
        }
        val partial = directoryPages.last().let { !it.received || it.next != null || it !== first && it.cached }
        if (partial && recentIndexAvailable) {
            val page = recentPage ?: DirectoryPage().also { recentPage = it }
            if (page.watch.registration == null) watch(page, memberRows.orderBy("lastMessage.at", Query.Direction.DESCENDING).limit(DIRECTORY_LIMIT), recent = true)
        } else {
            recentPage?.watch?.reset()
            recentPage = null
        }
        val selected = mutable.value.selected
        val rows = linkedMapOf<String, TeamMessageConversation>()
        for (page in directoryPages) for (row in page.rows) rows[row.id] = row
        val cachedIds = directoryPages.any { it.cached }
        val targets = listOfNotNull(selected.takeIf(String::isNotEmpty), directoryTarget).filterTo(mutableSetOf()) {
            (partial || cachedIds) && it !in rows
        }
        for (id in exactPages.keys - targets) exactPages.remove(id)?.watch?.reset()
        for (id in targets) {
            val page = exactPages.getOrPut(id) { DirectoryPage() }
            if (page.watch.registration == null) watch(page, memberRows.orderBy(FieldPath.documentId()).startAt(id).endAt(id).limit(1))
        }

        val previous = mutable.value.cache?.conversations.orEmpty().associateBy { it.id }
        // An ID page is authoritative in its covered range. The activity window only supplements it.
        val boundary = directoryPages.lastOrNull { it.received && it.next != null }?.next
        for (row in recentPage?.rows.orEmpty()) {
            if (boundary != null && row.id > boundary && row.id !in targets) rows.putIfAbsent(row.id, row)
        }
        for ((id, page) in exactPages) {
            val exact = page.rows.singleOrNull { it.id == id }
            val row = exact ?: previous[id]?.takeIf { page.cached }
            if (row != null) rows[id] = row
        }
        val cached = cachedIds || recentPage?.cached == true || exactPages.values.any { it.cached }
        val conversations = rows.values.map { row ->
            val old = previous[row.id]
            if (old === row) row else row.merging(old).let { if (old != null && it == old) old else it }
        }
        if (!directoryCached && cached) {
            directoryEpoch++
            AccountFirestoreCache.recover(db, directoryRecovery) {
                scope.isActive && teamWatchCurrent(life) && directoryCached && mutable.value.selected.isNotEmpty()
            }
        }
        directoryCached = cached
        mutable.update {
            it.copy(cache = it.cache?.copy(conversations = conversations, threads = it.cache.threads.filterKeys(rows::containsKey)),
                offline = sdkOffline(), directoryCached = cached, directoryReady = true,
                directoryHasMore = partial, directoryLoading = !directoryPages.last().received,
                directoryLookup = directoryTarget.takeUnless { cached },
                directoryReads = if (cached) emptyMap() else it.directoryReads,
                messageEchoes = if (cached || partial) it.messageEchoes else it.messageEchoes.filterKeys(rows::containsKey))
        }
        if (selected in rows) resumeSelected(life, requireServer = !cached)
        syncChanges()
        if (cached) return
        val creation = mutable.value.cache?.creation?.let(::outboxPayload)?.optString("conversationId")
        if (selected.isNotEmpty() && selected !in rows && selected != creation) loseConversation(selected)
        if (!partial) {
            val action = onDirectoryComplete
            onDirectoryComplete = null
            action?.invoke(mutable.value)
        }
        refresh()
    }

    private fun listenSignals(life: Long) {
        val query = AccountFirestoreCache.resolve(db).collection("teams").document(teamId).collection("signals")
        attachWatch(signalWatch, { teamWatchCurrent(life) }, { query.addSnapshotListener(MetadataChanges.INCLUDE, it) },
            { it.metadata.isFromCache }) { _, cached ->
            if (!cached) {
                artifactNeedsValidation = true; botsDirty = true; mutable.update { it.copy(botSignals = it.botSignals + 1) }; refresh()
            }
        }
    }

    private fun <T : Any> attachWatch(watch: Watch, current: () -> Boolean, subscribe: (EventListener<T>) -> ListenerRegistration,
        fromCache: (T) -> Boolean, onFailure: () -> Unit = {}, onDenied: () -> Unit = ::invalidate, onIndexMissing: (() -> Unit)? = null, receive: (T, Boolean) -> Unit) {
        if (!current() || watch.registration != null) return
        watch.retry?.cancel(); watch.retry = null
        val attempt = ++watch.attempt
        val registration = subscribe(EventListener<T> { snapshot, error ->
            if (watch.attempt != attempt || !current()) return@EventListener
            if (error != null) {
                if (error.code == FirebaseFirestoreException.Code.FAILED_PRECONDITION && onIndexMissing != null) {
                    watch.reset()
                    onIndexMissing()
                    return@EventListener
                }
                if (error.code == FirebaseFirestoreException.Code.PERMISSION_DENIED) { onDenied(); return@EventListener }
                if (error.code == FirebaseFirestoreException.Code.UNAUTHENTICATED) { invalidate(); return@EventListener }
                watch.detach()
                watch.failed = true
                onFailure()
                listenerFailed(error)
                if (error.code == FirebaseFirestoreException.Code.UNAVAILABLE || error.code == FirebaseFirestoreException.Code.DEADLINE_EXCEEDED) {
                    val failedAttempt = watch.attempt
                    val wait = watch.delayMs
                    watch.delayMs = (wait * 2).coerceAtMost(30_000L)
                    watch.retry = scope.launch {
                        delay(wait)
                        if (watch.attempt != failedAttempt || !current()) return@launch
                        watch.retry = null
                        attachWatch(watch, current, subscribe, fromCache, onFailure, onDenied, onIndexMissing, receive)
                    }
                }
            } else if (snapshot != null) {
                val cached = fromCache(snapshot)
                val recovered = watch.failed && !cached
                if (!cached) { watch.delayMs = 1_000L; watch.failed = false }
                receive(snapshot, cached)
                if (recovered && watch.attempt == attempt && current()) updateListenerStatus()
            }
        })
        if (watch.attempt == attempt && current()) watch.registration = registration else registration.remove()
    }

    private fun markDirectoryCached() {
        if (!directoryCached) directoryEpoch++
        directoryCached = true
        mutable.update { it.copy(directoryCached = true, directoryReads = emptyMap()) }
    }

    private fun sessionCurrent(life: Long) = active && lifecycle == life && auth.currentUser?.uid == uid
    private fun teamWatchCurrent(life: Long) = viewAttached && sessionCurrent(life) && membershipReady && !memberWatch.failed
    private fun lostFirestoreAccess(error: FirebaseFirestoreException) = error.code == FirebaseFirestoreException.Code.PERMISSION_DENIED ||
        error.code == FirebaseFirestoreException.Code.UNAUTHENTICATED

    private fun listenerFailed(error: FirebaseFirestoreException) {
        if (lostFirestoreAccess(error)) invalidate()
        else mutable.update { it.copy(offline = true, error = "MESSAGE_LISTENER_FAILED") }
    }

    private fun failedWatch(selected: String = mutable.value.selected) =
        memberWatch.failed || directoryPages.any { it.watch.failed } || recentPage?.watch?.failed == true ||
            exactPages.values.any { it.watch.failed } || signalWatch.failed || (selected.isNotEmpty() && readWatch.failed)

    private fun sdkOffline(selected: String = mutable.value.selected): Boolean =
        directoryCached || failedWatch(selected) || (selected.isNotEmpty() && messagesCached)

    private fun updateListenerStatus() {
        mutable.update { it.copy(offline = sdkOffline(), error = if (it.error == "MESSAGE_LISTENER_FAILED" && !failedWatch()) "" else it.error) }
    }

    /** The Inbox already covers its loaded page. Fetch other directory rows in batches and revalidate only changed account shards. */
    suspend fun watchDirectoryReads() {
        val accountInbox = inbox ?: return
        val life = lifecycle
        val directory = state.map { (if (it.directoryCached) emptyList() else it.cache?.conversations.orEmpty()) to directoryEpoch }.distinctUntilChanged()
            .map { (rows, epoch) -> rows.map { it.id } to epoch }.distinctUntilChanged()
        val pageIds = accountInbox.state.map { page ->
            page.rows.filter { it.ref.kind == "team" && it.ref.sourceId == teamId && it.ref.generation == generation }
                .mapTo(mutableSetOf()) { it.ref.conversationId }
        }.distinctUntilChanged()
        var signalEpoch = -1L
        try {
            combine(directory, pageIds, accountInbox.signalRevisions) { (ids, epoch), covered, signal ->
                Triple(ids.filterNot(covered::contains), epoch, signal)
            }.distinctUntilChanged().onEach { (missing, epoch, signal) ->
                if (!active || life != lifecycle) throw CancellationException()
                val retained = if (signal == null || signal.epoch != signalEpoch || directoryCached || epoch != directoryEpoch) emptyMap()
                    else mutable.value.directoryReads.filterKeys(missing.toHashSet()::contains)
                mutable.update { it.copy(directoryReads = retained) }
                if (signal == null || directoryCached || epoch != directoryEpoch) return@onEach
                signalEpoch = signal.epoch
                val signals = signal.shards
                val changed = missing.filter { id ->
                    val read = retained[id]
                    read == null || read.signalRevision != (signals[read.shard] ?: 0L)
                }
                for (ids in changed.chunked(51)) {
                    if (directoryCached || epoch != directoryEpoch || accountInbox.signalRevisions.value?.epoch != signalEpoch) break
                    val input = JSONObject().put("action", "readStates").put("conversationIds", JSONArray(ids))
                    val response = call(input, life)
                    val current = accountInbox.signalRevisions.value
                    if (directoryCached || epoch != directoryEpoch || current == null || current.epoch != signalEpoch) break
                    val currentSignals = current.shards
                    val requested = ids.toHashSet()
                    val reads = response.getJSONArray("states").objects().associate { row ->
                        row.getString("id") to TeamDirectoryRead.parse(row, signals)
                    }
                    val old = mutable.value.directoryReads
                    val next = TeamDirectoryRead.applyBatch(old, requested, reads, signals, currentSignals)
                    val omitted = (requested - reads.keys).filterTo(mutableSetOf()) { id ->
                        val shard = old[id]?.shard
                        if (shard == null) signals == currentSignals else signals[shard] == currentSignals[shard]
                    }
                    accountInbox.invalidateTeamRows(uid, teamId, generation, omitted)
                    mutable.update { it.copy(directoryReads = next, directoryReadEpoch = signalEpoch) }
                }
            }.retryWhen { error, attempt ->
                val retry = life == lifecycle && retryDirectoryReads(error)
                if (retry) delay(1_000L shl attempt.coerceAtMost(4).toInt())
                retry
            }.catch { error ->
                if (error is CancellationException) throw error
                if (life == lifecycle && error is TeamMessageFailure && (error.status == 401 || error.status == 403 || error.code == "STALE_MEMBERSHIP")) {
                    accountInbox.invalidateTeamRows(uid, teamId, generation)
                }
            }.collect()
        } finally {
            if (life == lifecycle) mutable.update { it.copy(directoryReads = emptyMap()) }
        }
    }
    /** A stored document broke the contract: show nothing half-parsed, say so, and stop this team's listeners (Desktop `INVALID_DATA`). */
    private fun invalidData() {
        mutable.update { it.copy(cache = it.cache?.copy(conversations = emptyList(), threads = emptyMap()), selected = "", error = "INVALID_DATA", offline = true, bots = emptyList(), tasks = emptyList(), artifact = null, readsReady = false, triageReasons = emptyMap()) }
        stop()
    }
    private fun detachCache() {
        if (!viewAttached || !sessionCurrent(lifecycle)) return
        resetDirectory(preserveTargets = true)
        readWatch.reset(); memberWatch.reset(); signalWatch.reset()
        historyJob?.cancel(); historyJob = null; historyChanges = null
        syncJob?.cancel(); syncJob = null; resetChangeRetry()
        membershipReady = false
        // The old in-memory window must not suppress the first authorized
        // history read against a newly created disk cache.
        needsAuthoritativeHistory = true
        messagesCached = true
        mutable.update { it.copy(loadingHistory = false, readsReady = false, offline = true) }
        markDirectoryCached()
    }

    private fun rebindCache() {
        if (!viewAttached || !sessionCurrent(lifecycle)) return
        detachCache()
        listenMember(lifecycle)
    }

    // A long outage can outlast the bounded probe sequence. A validated
    // offline-to-online transition may start another one, never grant access.
    fun networkRestored() {
        val life = lifecycle
        fun waiting() = scope.isActive && teamWatchCurrent(life) && mutable.value.selected.isNotEmpty() &&
            (directoryCached || messagesCached)
        if (waiting()) AccountFirestoreCache.recover(db, networkRecovery, ::waiting)
    }

    /** The banner's Reconnect skips the wait for a terminal listener and asks the server again. */
    fun reconnect() {
        val life = lifecycle
        if (!sessionCurrent(life)) return
        botsDirty = true
        resetChangeRetry()
        listenMember(life)
        listenTeam(life, manual = true)
        resumeSelected(life, manual = true, requireServer = true)
        syncChanges()
        refresh()
    }
    fun stop() {
        submissionFailure = null
        retryViewerRefresh = false
        active = false; viewAttached = false; onDeliveryIdle = null; pendingOperations = 0; lifecycle++; job?.cancel(); retry?.cancel(); deadline?.cancel(); deadline = null; job = null; retry = null
        visualizationLeases.clear(); visibleVisualizations.clear()
        resetDirectory(); readWatch.reset(); memberWatch.reset(); signalWatch.reset()
        historyJob?.cancel(); historyChanges = null; syncJob?.cancel(); resetChangeRetry(); membershipReady = false; selectionEpoch++; triageLooked.clear()
        auth.removeAuthStateListener(authListener); running = false; again = false
        acceptedOutbox.clear()
        mutable.update { it.copy(offline = true, messageEchoes = emptyMap()) }
    }
    /** Sign-out or account change: stop everything and forget the team. */
    fun reset() {
        stop()
        VisualizationBundleCache.shared.clear()
        mutable.value = TeamMessagingState()
    }
    private fun invalidate() {
        if (!active) return
        VisualizationBundleCache.shared.clear()
        AccountFirestoreCache.revoke(db, uid)
        val retire = onDeliveryIdle
        val owner = uid; val team = teamId; val epoch = generation
        mutable.value = TeamMessagingState(error = "MEMBERSHIP_REQUIRED", revoked = true)
        scope.launch { try { withContext(Dispatchers.IO) { storage.update(owner, team, epoch) { TeamMessageCache(owner, team, epoch) }; storage.clearDraftFiles(owner, team, epoch) } } catch (_: Exception) { } }
        stop()
        retire?.invoke()
    }
    private suspend fun commit(life: Long, conversation: String? = null, originals: List<TeamDraftFile> = emptyList(), reduce: (TeamMessageCache) -> TeamMessageCache) {
        if (!active || life != lifecycle || auth.currentUser?.uid != uid) throw CancellationException()
        val owner = uid; val team = teamId; val epoch = generation
        val cache = withContext(Dispatchers.IO) { storage.update(owner, team, epoch, conversation, originals, reduce) }
        if (!active || life != lifecycle || auth.currentUser?.uid != uid) throw CancellationException()
        mutable.update { it.copy(cache = cache.copy(conversations = it.cache?.conversations ?: emptyList(), threads = it.cache?.threads ?: emptyMap())) }
    }
    private suspend fun retireAcceptedOutbox(life: Long, id: String) {
        commit(life) { cache -> cache.copy(outbox = cache.outbox.filterNot { outboxPayload(it).optString("changeId") == id }) }
        acceptedOutbox.remove(id)
    }

    private suspend fun reload(life: Long) {
        if (!active || life != lifecycle || auth.currentUser?.uid != uid) throw CancellationException()
        val owner = uid; val team = teamId; val epoch = generation
        val cache = withContext(Dispatchers.IO) { storage.load(owner, team, epoch) }
        if (!active || life != lifecycle || auth.currentUser?.uid != uid) throw CancellationException()
        mutable.update { it.copy(cache = cache.copy(conversations = it.cache?.conversations ?: emptyList(), threads = it.cache?.threads ?: emptyMap())) }
    }
    fun select(id: String) {
        if (id != mutable.value.selected) clearSubmissionFailure()
        selectionEpoch++
        visualizationLeases.clear(); visibleVisualizations.clear()
        val life = lifecycle
        messagesCached = true
        needsAuthoritativeHistory = true
        lastChange = 0
        readWatch.reset()
        historyJob?.cancel()
        historyChanges = null
        syncJob?.cancel()
        resetChangeRetry()
        mutable.update { it.copy(selected = id, offline = sdkOffline(id), tasks = emptyList(), artifact = null,
            readsReady = false, loadingHistory = false, cache = it.cache?.copy(threads = emptyMap())) }
        if (teamWatchCurrent(life) && (exactPages.isNotEmpty() ||
            id.isNotEmpty() && mutable.value.directoryHasMore && directoryPages.none { page -> page.rows.any { it.id == id } })) {
            listenDirectory(life)
        }
        resumeSelected(life)
        refresh()
    }

    private fun resumeSelected(life: Long, manual: Boolean = false, requireServer: Boolean = false) {
        val id = mutable.value.selected
        if (id.isEmpty() || !teamWatchCurrent(life)) return
        val conversation = mutable.value.cache?.conversations?.firstOrNull { it.id == id } ?: return
        val epoch = selectionEpoch
        if (manual || !readWatch.failed) listenSelectedRead(life, epoch, id)
        if (historyJob?.isActive == true || !needsAuthoritativeHistory) return
        if (!requireServer && mutable.value.cache?.threads?.containsKey(id) == true) return
        val target = InboxRef("team", teamId, id, generation)
        scope.launch { if (selectionCurrent(life, epoch, id)) inbox?.prime(target) }
        loadHistory(id, older = false, requireServer = requireServer, baseline = conversation.lastChangeSeq)
    }

    private fun listenSelectedRead(life: Long, epoch: Long, id: String) {
        val readMark = AccountFirestoreCache.resolve(db).collection("teams").document(teamId).collection("conversations").document(id).collection("reads").document(uid)
        attachWatch(readWatch, { teamWatchCurrent(life) && selectionCurrent(life, epoch, id) },
            { readMark.addSnapshotListener(MetadataChanges.INCLUDE, it) }, { it.metadata.isFromCache },
            onFailure = { mutable.update { it.copy(readsReady = false) } },
            onDenied = { loseConversation(id) }) { snapshot, cached ->
            val current = snapshot.getLong("generation") == generation
            val seq = if (current) snapshot.getLong("lastReadSeq") ?: 0 else 0
            mutable.update { it.copy(readsReady = it.readsReady || current || !cached,
                cache = it.cache?.copy(conversations = it.cache.conversations.map { c -> if (c.id == id) c.copy(lastReadSeq = maxOf(c.lastReadSeq, seq),
                    confirmedReadSeq = if (cached || snapshot.metadata.hasPendingWrites()) c.confirmedReadSeq else maxOf(c.confirmedReadSeq, seq)) else c })) }
        }
    }

    private fun selectionCurrent(life: Long, epoch: Long, id: String) =
        sessionCurrent(life) && epoch == selectionEpoch && mutable.value.selected == id

    private fun loseConversation(id: String) {
        if (teamId.startsWith("f_")) { invalidate(); return }
        if (mutable.value.cache?.threads?.containsKey(id) == true || mutable.value.selected == id)
            AccountFirestoreCache.revoke(db, uid)
        for (page in directoryPages + listOfNotNull(recentPage)) page.rows = page.rows.filterNot { it.id == id }
        if (mutable.value.selected == id) select("")
        mutable.update {
            it.copy(cache = it.cache?.let { cache ->
                cache.copy(conversations = cache.conversations.filterNot { row -> row.id == id }, threads = cache.threads - id)
            }, messageEchoes = it.messageEchoes - id)
        }
    }

    private fun losesMessagingWorkspace(code: String): Boolean =
        code in lostTeamSession || teamId.startsWith("f_") && code == "CONVERSATION_REQUIRED"

    private fun loadHistory(id: String, older: Boolean, requireServer: Boolean = false, baseline: Long? = null, fromSeq: Long? = null) {
        historyJob?.cancel()
        val life = lifecycle
        val epoch = selectionEpoch
        val prior = mutable.value.cache?.threads?.get(id)
        val before = if (older) prior?.messages?.firstOrNull()?.seq ?: return else null
        val changesDuringRead = mutableMapOf<String, TeamMessage>()
        historyChanges = changesDuringRead
        mutable.update { it.copy(loadingHistory = true) }
        historyJob = scope.launch(start = CoroutineStart.LAZY) {
            val messages = AccountFirestoreCache.resolve(db).collection("teams").document(teamId).collection("conversations").document(id).collection("messages")
            var query = messages.orderBy("seq", Query.Direction.DESCENDING).limit(50)
            if (before != null) query = query.startAfter(before)
            if (fromSeq != null) query = messages.orderBy("seq").startAt(fromSeq).limit(50)
            try {
                val snapshot = (if (requireServer) query.get(Source.SERVER) else query.get()).await()
                if (!selectionCurrent(life, epoch, id)) return@launch
                val page = snapshot.documents.map(::parseMessage).map { message ->
                    changesDuringRead[message.id]?.takeIf { it.changeSeq > message.changeSeq } ?: message
                }.sortedBy { it.seq }
                val latestWindow = mutable.value.cache?.threads?.get(id)
                val latest = latestWindow?.messages.orEmpty()
                if (fromSeq != null) {
                    val last = mutable.value.cache?.conversations?.firstOrNull { it.id == id }?.lastSeq ?: return@launch
                    if (page.isEmpty() || page.withIndex().any { (i, row) -> row.seq != fromSeq + i } ||
                        page.size < 50 && page.last().seq < last) {
                        mutable.update { it.copy(error = "INVALID_MESSAGE_SNAPSHOT") }
                        return@launch
                    }
                    val bounded = mergeTeamHistory(page, latest.filter { it.seq in fromSeq..page.last().seq })
                    val window = TeamMessageThread(bounded, fromSeq > 1, page.last().seq < last)
                    mutable.update { it.copy(cache = it.cache?.copy(threads = mapOf(id to window))) }
                    return@launch
                }
                val merged = if (older) mergeTeamHistory(page, latest) else {
                    val first = page.firstOrNull()?.seq
                    mergeTeamHistory(page, changesDuringRead.values.filter { first == null || it.seq >= first })
                }
                val window = TeamMessageThread(
                    messages = if (older) merged.take(200) else merged.takeLast(200),
                    hasEarlier = page.size == 50 && (page.firstOrNull()?.seq ?: 0) > 1,
                    hasLater = older && (merged.size > 200 || latestWindow?.hasLater == true),
                )
                if (!older) {
                    messagesCached = snapshot.metadata.isFromCache
                    needsAuthoritativeHistory = messagesCached
                    if (!messagesCached && baseline != null) lastChange = maxOf(lastChange, baseline)
                }
                mutable.update {
                    val next = it.copy(cache = it.cache?.copy(threads = mapOf(id to window)), offline = sdkOffline())
                    if (snapshot.metadata.isFromCache) next else next.confirmOutbox(id, window.messages, uid)
                }
                if (!messagesCached) syncChanges()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (selectionCurrent(life, epoch, id)) {
                    if (failure is FirebaseFirestoreException && failure.code == FirebaseFirestoreException.Code.PERMISSION_DENIED) loseConversation(id)
                    else if (failure is FirebaseFirestoreException) {
                        listenerFailed(failure)
                        if (requireServer && needsAuthoritativeHistory && !lostFirestoreAccess(failure))
                            scheduleChangeRetry(life, epoch, id, "MESSAGE_LISTENER_FAILED")
                    }
                    else mutable.update { it.copy(error = "INVALID_MESSAGE_SNAPSHOT") }
                }
            } finally {
                if (selectionCurrent(life, epoch, id) && historyJob === coroutineContext[Job]) {
                    historyJob = null; historyChanges = null
                    mutable.update { it.copy(loadingHistory = false) }
                    if (!older && !requireServer && needsAuthoritativeHistory && !directoryCached) {
                        resumeSelected(life, requireServer = true)
                    } else if (!messagesCached) syncChanges()
                }
            }
        }
        historyJob?.start()
    }

    fun loadBotPage(id: String, first: Long) {
        val state = mutable.value
        val chat = state.cache?.conversations?.firstOrNull { it.id == id } ?: return
        if (state.selected == id && !state.offline && chat.kind == "bot_dm" && first in 1..chat.lastSeq &&
            historyJob?.isActive != true) loadHistory(id, older = false, requireServer = true, fromSeq = first)
    }

    fun loadEarlier(id: String) {
        if (mutable.value.selected == id && historyJob?.isActive != true) loadHistory(id, older = true, requireServer = !directoryCached)
    }

    fun jumpLatest(id: String) {
        if (mutable.value.selected == id) {
            val latest = mutable.value.cache?.conversations?.firstOrNull { it.id == id }
            loadHistory(id, older = false, requireServer = !directoryCached, baseline = latest?.lastChangeSeq)
        }
    }

    suspend fun postHistory(id: String, postId: String, before: Long? = null): TeamPostPage {
        val life = lifecycle
        val selection = selectionEpoch
        if (!selectionCurrent(life, selection, id)) throw CancellationException()
        val request = JSONObject().put("action", "postHistory").put("conversationId", id).put("postId", postId)
        if (before != null) request.put("before", before)
        val result = call(request, life)
        if (!selectionCurrent(life, selection, id)) throw CancellationException()
        return TeamPostPage(TeamMessage.parse(result.getJSONObject("root")),
            result.getJSONArray("replies").objects().map(TeamMessage::parse),
            result.optLong("next").takeIf { it > 0L })
    }

    /** Resolve a notification target with a current, scoped server read. */
    suspend fun messageForNavigation(conversationId: String, messageId: String): TeamMessage? {
        val life = lifecycle
        val selection = selectionEpoch
        if (!selectionCurrent(life, selection, conversationId)) return null
        if (!Regex("^[A-Za-z0-9_-]{1,128}$").matches(messageId)) return null
        val opening = mutable.value.cache?.conversations?.firstOrNull { it.id == conversationId } ?: return null
        val admission = opening.channelGeneration("user:$uid")
        fun stillAdmitted() = selectionCurrent(life, selection, conversationId) &&
            mutable.value.cache?.conversations?.firstOrNull { it.id == conversationId }?.channelGeneration("user:$uid") == admission
        val collection = AccountFirestoreCache.resolve(db).collection("teams").document(teamId).collection("conversations").document(conversationId).collection("messages")
        val document = collection.document(messageId).get(Source.SERVER).await()
        if (!stillAdmitted() || !document.exists()) return null
        val target = parseMessage(document)
        if (target.postId != null || target.channelPost) return target
        // Finish the opening page before replacing it with the source notification's historical window.
        // A cache-only open can chain a second, server-backed page in its completion callback.
        while (true) {
            val pending = historyJob ?: break
            pending.join()
            if (!stillAdmitted()) return null
            if (historyJob === pending) break
        }
        val current = mutable.value.cache ?: return null
        if (current.threads[conversationId]?.messages?.any { it.id == messageId } == true) return target
        val conversation = current.conversations.firstOrNull { it.id == conversationId } ?: return null
        val page = collection.orderBy("seq").startAt((target.seq - 24).coerceAtLeast(1)).limit(50).get(Source.SERVER).await()
        if (!stillAdmitted()) return null
        val rows = page.documents.map(::parseMessage)
        if (rows.none { it.id == messageId }) return null
        val latest = mutable.value.cache?.conversations?.firstOrNull { it.id == conversationId } ?: return null
        val interval = rows.first().seq..rows.last().seq
        messagesCached = false
        needsAuthoritativeHistory = false
        lastChange = maxOf(lastChange, conversation.lastChangeSeq)
        mutable.update { state ->
            val cache = state.cache ?: return@update state
            val updates = cache.threads[conversationId]?.messages.orEmpty().filter { it.seq in interval }
            val window = TeamMessageThread(mergeTeamHistory(rows, updates), interval.first > 1, interval.last < latest.lastSeq)
            state.copy(cache = cache.copy(threads = mapOf(conversationId to window)), offline = sdkOffline())
        }
        syncChanges()
        return target
    }

    private fun parseMessage(doc: DocumentSnapshot): TeamMessage {
        val data = JSONObject(doc.data ?: throw TeamMessageFailure("INVALID_DATA")).put("id", doc.id)
        for (key in listOf("createdAt", "editedAt")) {
            (doc.get(key) as? Timestamp)?.let { data.put(key, java.time.Instant.ofEpochMilli(it.toDate().time).toString()) }
        }
        return TeamMessage.parse(data)
    }

    private fun resetChangeRetry() {
        changeRetry?.cancel()
        changeRetry = null
        changeRetryDelay = 1_000L
        changeFailure = null
    }

    // A quiet conversation has no pending delivery or busy Bot to drive an incremental read.
    private fun scheduleChangeRetry(life: Long, epoch: Long, id: String, code: String, retryAfterMs: Long? = null) {
        if (!selectionCurrent(life, epoch, id) || changeRetry?.isActive == true) return
        changeFailure = code
        val wait = maxOf(changeRetryDelay, retryAfterMs ?: 0L)
        changeRetryDelay = (changeRetryDelay * 2).coerceAtMost(30_000L)
        changeRetry = scope.launch {
            delay(wait)
            changeRetry = null
            if (!selectionCurrent(life, epoch, id) || !teamWatchCurrent(life) || directoryCached) return@launch
            if (needsAuthoritativeHistory) {
                historyJob?.join()
                if (!selectionCurrent(life, epoch, id) || directoryCached) return@launch
                if (needsAuthoritativeHistory) resumeSelected(life, requireServer = true)
                else syncChanges()
            } else syncChanges()
        }
    }

    private fun syncChanges() {
        val id = mutable.value.selected
        val initial = mutable.value.cache?.threads?.get(id) ?: return
        if (!active || id.isEmpty() || syncJob?.isActive == true || changeRetry?.isActive == true || directoryCached || needsAuthoritativeHistory) return
        if (initial.messages.isEmpty() && historyJob?.isActive == true) return
        val life = lifecycle
        val epoch = selectionEpoch
        syncJob = scope.launch {
            try {
                while (selectionCurrent(life, epoch, id)) {
                    val conversation = mutable.value.cache?.conversations?.firstOrNull { it.id == id } ?: return@launch
                    if (conversation.lastChangeSeq <= lastChange) break
                    val request = JSONObject().put("action", "sync").put("conversationId", id).put("after", lastChange).put("limit", 50)
                    val response = call(request, life)
                    if (!selectionCurrent(life, epoch, id)) return@launch
                    val changes = response.getJSONArray("changes").objects()
                    if (changes.isEmpty() || changes.withIndex().any { (index, change) -> change.getLong("seq") != lastChange + index + 1 }) {
                        throw TeamMessageFailure("CHANGE_GAP")
                    }
                    val updated = response.getJSONArray("messages").objects().map(TeamMessage::parse)
                    historyChanges?.let { inFlight ->
                        for (message in updated) {
                            if ((inFlight[message.id]?.changeSeq ?: -1) < message.changeSeq) inFlight[message.id] = message
                        }
                    }
                    val current = mutable.value.cache?.threads?.get(id) ?: return@launch
                    val byId = current.messages.associateBy { it.id }.toMutableMap()
                    val first = current.messages.firstOrNull()?.seq
                    for (message in updated) {
                        val previous = byId[message.id]
                        if (previous != null && previous.changeSeq < message.changeSeq ||
                            previous == null && !current.hasLater && (first == null || message.seq >= first)) {
                            byId[message.id] = message
                        }
                    }
                    val merged = byId.values.sortedBy { it.seq }
                    val window = current.copy(messages = merged.takeLast(200), hasEarlier = current.hasEarlier || merged.size > 200)
                    lastChange = changes.last().getLong("seq")
                    messagesCached = false
                    mutable.update {
                        it.copy(cache = it.cache?.copy(threads = mapOf(id to window)), offline = sdkOffline())
                            .confirmOutbox(id, window.messages, uid)
                    }
                }
                if (selectionCurrent(life, epoch, id) && changeFailure != null) {
                    mutable.update { it.copy(offline = sdkOffline(), error = if (it.error == changeFailure) "" else it.error) }
                    resetChangeRetry()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (selectionCurrent(life, epoch, id)) {
                    val code = (failure as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE"
                    if (losesMessagingWorkspace(code)) invalidate()
                    else if (code == "CONVERSATION_REQUIRED" || code == "STALE_CHANNEL_MEMBERSHIP") loseConversation(id)
                    else {
                        mutable.update { it.copy(offline = true, error = code) }
                        if (code == "CHANGE_GAP") needsAuthoritativeHistory = true
                        if (code == "CHANGE_GAP" || retryDirectoryReads(failure))
                            scheduleChangeRetry(life, epoch, id, code, (failure as? TeamMessageFailure)?.retryAfterMs)
                    }
                }
            }
        }
    }
    fun refreshTasks() { refresh() }
    fun refresh() {
        if (!active || mutable.value.revoked) return
        if (running) { again = true; return }
        running = true; val life = lifecycle
        job = scope.launch {
            try {
                val journalRevision = storage.revision
                reload(life)
                val hadCreation = mutable.value.cache?.creation != null
                var retryFailure: Exception? = null
                val blockedConversations = mutableSetOf<String>()
                val creationLease = System.currentTimeMillis() + 30000
                if (mutable.value.cache?.creation != null) commit(life) { old -> val creation = old.creation; if (creation != null && !creation.has("error") && creation.optLong("leaseUntil") <= System.currentTimeMillis()) old.copy(creation = JSONObject(creation.toString()).put("leaseUntil", creationLease).put("attempted", true)) else old }
                mutable.value.cache?.creation?.takeIf { it.optLong("leaseUntil") == creationLease }?.let { creation ->
                    try {
                        val body = JSONObject(creation.toString()).also { it.remove("error"); it.remove("leaseUntil"); it.remove("attempted") }
                        val ack = call(body, life)
                        if (body.optString("kind") == "dm" && ack.optString("conversationId") != body.getString("conversationId"))
                            throw TeamMessageFailure("CONVERSATION_REJECTED")
                        commit(life) { it.copy(creation = null) }
                        if (viewAttached && mutable.value.selected.isEmpty()) select(creation.optJSONObject("payload")?.getString("conversationId") ?: creation.getString("conversationId"))
                    } catch (error: CancellationException) { throw error }
                    catch (error: Exception) {
                        val code = (error as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE"
                        if (losesMessagingWorkspace(code)) throw error
                        val permanent = permanentSafetyFailure(code) || code in setOf("CONVERSATION_REQUIRED", "CONVERSATION_REJECTED", "PARTICIPANT_REQUIRED", "BOT_USE_REQUIRED", "INVALID_BOT_TARGET", "BOT_PARTICIPANT_REQUIRED", "INVALID_INPUT")
                        commit(life) { it.copy(creation = it.creation?.let { value -> JSONObject(value.toString()).also { item -> item.remove("leaseUntil"); if (permanent) item.put("error", code) } }) }
                        if (!permanent) retryFailure = error
                    }
                }
                if (hadCreation || storage.revision != journalRevision) reload(life)
                for (pending in mutable.value.cache?.outbox ?: emptyList()) {
                    if (pending.has("error")) continue
                    val payload = outboxPayload(pending)
                    val destination = payload.getString("conversationId")
                    if (destination in blockedConversations) continue
                    val id = payload.getString("changeId")
                    if (id in acceptedOutbox) {
                        retireAcceptedOutbox(life, id)
                        continue
                    }
                    val lease = System.currentTimeMillis() + 30000
                    commit(life) { it.copy(outbox = it.outbox.map { value -> if ((value.optJSONObject("payload")?.getString("changeId") ?: value.getString("changeId")) == id && !value.has("error") && value.optLong("leaseUntil") <= System.currentTimeMillis()) JSONObject(value.toString()).put("leaseUntil", lease).put("attempted", true) else value }) }
                    val claimed = mutable.value.cache?.outbox?.find { outboxPayload(it).getString("changeId") == id }
                    if (claimed == null || claimed.optLong("leaseUntil") != lease || claimed.has("error")) {
                        if (claimed != null && !claimed.has("error")) blockedConversations.add(destination)
                        continue
                    }
                    val intent = claimed
                    val body = JSONObject(intent.toString()).also { it.remove("error"); it.remove("leaseUntil"); it.remove("attempted"); it.remove("attachmentNames"); it.remove("attachmentDrafts") }
                    try { call(body, life, queuedDelivery = true) }
                    catch (error: CancellationException) { throw error }
                    catch (error: Exception) {
                        val code = (error as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE"
                        if (losesMessagingWorkspace(code)) throw error
                        val permanent = permanentSafetyFailure(code) || code in setOf("CONVERSATION_REQUIRED", "STALE_CHANNEL_MEMBERSHIP", "MESSAGE_ID_CONFLICT", "MESSAGE_RECALLED", "MESSAGE_AUTHOR_REQUIRED", "REPLY_REQUIRED", "CHANNEL_POSTING_DENIED", "CHANNEL_POST_REQUIRED", "CHANNEL_MODE_CHANGED", "MENTION_TARGET_REQUIRED", "REQUEST_QUOTA_EXCEEDED", "CONVERSATION_POLICY_REQUIRED", "INPUT_GRANT_REQUIRED", "COMMAND_ID_CONFLICT", "BOT_USE_REQUIRED", "INVALID_BOT_TARGET", "BOT_PARTICIPANT_REQUIRED", "INVALID_INPUT", "WAIT_REQUIRED", "WAIT_RECIPIENT_REQUIRED", "WAIT_CLOSED", "TASK_REVOKED", "ATTACHMENT_REQUIRED", "ATTACHMENT_LIMIT", "ATTACHMENT_TYPE", "UPLOAD_EXPIRED", "BOT_MAINTAINER_CHANGED")
                        commit(life) { it.copy(outbox = it.outbox.map { value -> if ((value.optJSONObject("payload")?.getString("changeId") ?: value.getString("changeId")) == id) JSONObject(value.toString()).also { it.remove("leaseUntil"); if (permanent) it.put("error", code) } else value }) }
                        if (!permanent) {
                            blockedConversations.add(destination)
                            retryFailure = error
                        }
                        continue
                    }
                    acceptedOutbox.add(id)
                    if (viewAttached && createsMessage(intent)) {
                        val payload = outboxPayload(intent)
                        val conversation = payload.getString("conversationId")
                        val message = payload.getString("messageId")
                        mutable.update { current ->
                            val alreadyPublished = current.cache?.threads?.get(conversation)?.messages.orEmpty().any {
                                it.id == message && it.authorKind == "user" && it.authorUid == uid
                            }
                            if (alreadyPublished) current else current.copy(messageEchoes = current.messageEchoes +
                                (conversation to (current.messageEchoes[conversation].orEmpty() + intent)))
                        }
                    }
                    retireAcceptedOutbox(life, id)
                    removeLocalDraftFiles(outboxPayload(intent).optJSONArray("attachments")?.strings().orEmpty(), life)
                }
                for (pending in mutable.value.cache?.commands ?: emptyList()) {
                    if (pending.has("error")) continue
                    val commandId = pending.getString("commandId"); val lease = System.currentTimeMillis() + 30000
                    commit(life) { it.copy(commands = it.commands.map { value -> if (value.getString("commandId") == commandId && value.optLong("leaseUntil") <= System.currentTimeMillis()) JSONObject(value.toString()).put("leaseUntil", lease).put("attempted", true) else value }) }
                    val intent = mutable.value.cache?.commands?.find { it.getString("commandId") == commandId && it.optLong("leaseUntil") == lease } ?: continue
                    try {
                        call(JSONObject(intent.toString()).also { it.remove("leaseUntil"); it.remove("attempted"); it.remove("error") }, life)
                        commit(life) { it.copy(commands = it.commands.filter { value -> value.getString("commandId") != commandId }) }
                        botsDirty = true
                    } catch (error: CancellationException) { throw error }
                    catch (error: Exception) {
                        val code = (error as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE"
                        val permanent = permanentSafetyFailure(code) || code in setOf("INVALID_INPUT", "COMMAND_ID_CONFLICT", "BOT_REVISION_CONFLICT", "MAINTAINER_REQUIRED", "BOT_MAINTAINER_CHANGED")
                        commit(life) { it.copy(commands = it.commands.map { value -> if (value.getString("commandId") == commandId) JSONObject(value.toString()).also { item -> item.remove("leaseUntil"); if (permanent) item.put("error", code) } else value }) }
                        if (!permanent) retryFailure = error
                    }
                }
                retryFailure?.let { throw it }
                if (!viewAttached) {
                    retryDelay = 1000L
                    return@launch
                }
                if (botsDirty) {
                    botsDirty = false
                    try {
                        val bots = mutableListOf<TeamBotCard>()
                        var after: String? = null
                        do {
                            val page = execute("listSharedBots", JSONObject().also { payload -> after?.let { payload.put("after", it) } }, life)
                            val rows = page.getJSONArray("bots").objects().map(TeamBotCard::parse)
                            val next = if (page.isNull("nextCursor")) null else page.getString("nextCursor")
                            if (rows.size > 100 || next != null && (next != rows.lastOrNull()?.sharedBotId || after?.let { next <= it } == true))
                                throw TeamMessageFailure("INVALID_DATA")
                            bots.addAll(rows)
                            after = next
                        } while (after != null)
                        mutable.update { it.copy(bots = TeamBotEntry.acceptSnapshot(it.bots, bots, System.currentTimeMillis()), botsLoaded = true, botsFailed = false) }
                    }
                    catch (error: Exception) { botsDirty = true; throw error }
                }
                if (artifactNeedsValidation) {
                    artifactNeedsValidation = false
                    mutable.value.artifact?.let { current ->
                        try { execute("readArtifact", JSONObject().put("artifactId", current.artifactId), life) }
                        catch (error: CancellationException) { throw error }
                        catch (_: Exception) { mutable.update { it.copy(artifact = null) } }
                    }
                }
                val id = mutable.value.selected
                observeTasks(id.takeIf { selected -> mutable.value.cache?.conversations?.any { it.id == selected } == true }, life)
                // A successful directory refresh cannot resolve a rejected local submission.
                if (retryViewerRefresh && changeFailure == null) updateListenerStatus()
                retryViewerRefresh = false
                mutable.update { it.copy(error = submissionFailure ?: it.cache?.commands?.firstOrNull { intent -> intent.has("error") }?.getString("error")
                    ?: if (failedWatch()) "MESSAGE_LISTENER_FAILED" else "") }; retryDelay = 1000L
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                if (active && lifecycle == life) {
                    val code = (error as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE"
                    again = false
                    retryViewerRefresh = viewAttached && retryDirectoryReads(error)
                    mutable.update { it.copy(offline = true, error = code, bots = it.bots.map(TeamBotEntry::unverified), tasks = emptyList(), artifact = null, botsFailed = true) }
                    if (losesMessagingWorkspace(code)) invalidate()
                }
            } finally {
                if (lifecycle == life) {
                    running = false
                    scheduleRetry()
                    if (viewAttached) scheduleDeadline()
                    if (again) { again = false; refresh() } else maybeRetireDelivery()
                }
            }
        }
    }
    fun canSaveTaskReport(team: TeamSummary, viewer: String, life: Long) =
        teamWatchCurrent(life) && !mutable.value.revoked && uid == viewer && teamId == team.id && generation == team.generation

    /** Scope is the requesting member, even when a conversation is open in another pane. */
    suspend fun taskReport(team: TeamSummary, viewer: String, csv: Boolean): Pair<Long, ByteArray> {
        val life = lifecycle
        fun checkOwner() {
            if (!canSaveTaskReport(team, viewer, life)) throw TeamMessageFailure("STALE_MEMBERSHIP")
        }
        val report = TeamTaskReport(TeamMemberRef(viewer, team.generation), System.currentTimeMillis())
        var after: String? = null
        do {
            checkOwner()
            val page = execute("listTasks", JSONObject().apply { after?.let { put("after", it) } }, life)
            checkOwner()
            after = if (page.isNull("next")) null else page.getString("next")
            report.add(page.getJSONArray("tasks").objects().map(TeamTask::parse), after)
        } while (after != null)
        val bytes = withContext(Dispatchers.Default) { report.bytes(csv) }
        checkOwner()
        return life to bytes
    }

    private suspend fun observeTasks(conversationId: String?, life: Long) {
        val payload = JSONObject(); conversationId?.let { payload.put("conversationId", it) }
        val selection = mutable.value.selected
        val tasks = try {
            execute("listTasks", payload, life).getJSONArray("tasks").objects().map(TeamTask::parse)
        } catch (error: TeamMessageFailure) {
            if (conversationId == null || losesMessagingWorkspace(error.code) ||
                error.code !in setOf("CONVERSATION_REQUIRED", "STALE_CHANNEL_MEMBERSHIP")) throw error
            emptyList()
        }
        mutable.update { if (viewAttached && it.selected == selection) it.copy(tasks = tasks) else it }
    }
    fun refreshTask(taskId: String) = launchOperation {
        val selection = mutable.value.selected
        val task = TeamTask.parse(execute("getTask", JSONObject().put("taskId", taskId), lifecycle))
        mutable.update { if (it.selected == selection) it.copy(tasks = if (it.tasks.any { old -> old.taskId == taskId }) it.tasks.map { old -> if (old.taskId == taskId) task else old } else it.tasks + task) else it }
    }
    /**
     * Sets which Bots of a Chat judge for themselves whether to answer it, and, when given, how many of them answer one message nobody asked them about (1 to 5)
     * and whether a message that mentions only people is judged like any other (`judge`) or is for them alone (`quiet`); what is left out is left as it is.
     * The listener brings the new setting.
     */
    fun setConversationAutoReply(conversation: TeamMessageConversation, expectedRevision: Long, targets: List<String>, maxReplies: Int? = null, humanMentions: String? = null, onFailed: () -> Unit = {}) = launchOperation {
        val payload = conversation.botSettingsPayload(uid, expectedRevision).put("targets", JSONArray(targets))
        if (maxReplies != null) payload.put("maxReplies", maxReplies)
        if (humanMentions != null) payload.put("humanMentions", humanMentions)
        try { execute("setConversationAutoReply", payload, lifecycle) }
        catch (error: Exception) { if (error !is CancellationException) onFailed(); throw error }
    }
    /**
     * Sets what one Bot of a Chat may use here, within what it published: [narrowing] is the whole narrowing, null lifts it. [expectedRevision] is the revision of
     * that Bot's entry in the Chat (0 when it has none), so a change someone else made meanwhile is not written over. Returns the revision of the Bot's entry that
     * the write made: the Chat's listener has brought the new setting once its entry has reached it. Fails with a [TeamMessageFailure].
     */
    suspend fun setConversationBotScope(conversation: TeamMessageConversation, sharedBotId: String, expectedRevision: Long, narrowing: TeamBotScopeNarrowing?): Long = onModel {
        execute("setConversationBotScope", conversation.botSettingsPayload(uid, expectedRevision).put("sharedBotId", sharedBotId)
            .put("scope", narrowing?.json() ?: JSONObject.NULL), lifecycle).getLong("revision")
    }
    /** Reads the Bot cards again: what a Bot shares may have changed under the person looking at it. */
    fun refreshBots() { botsDirty = true; refresh() }
    /** Stops a task: at once while it is queued or waiting, at the worker's next check while the Bot is working. A task that has already ended stays as it is. */
    fun cancelTask(taskId: String) = launchOperation {
        try { execute("cancelTask", JSONObject().put("taskId", taskId), lifecycle) }
        catch (error: TeamMessageFailure) { if (error.code != "TASK_FINISHED") throw error }
        refreshTask(taskId)
    }
    /** Approves or declines the list change a task waits on. [ids] are made once per decision by the caller: sending them again repeats the same command. */
    fun decideWait(waitId: String, taskId: String, approve: Boolean, ids: TeamDecisionIds) = launchOperation {
        val payload = JSONObject().put("conversationId", mutable.value.selected).put("waitId", waitId).put("messageId", ids.messageId).put("changeId", ids.changeId).put("decision", if (approve) "approve" else "deny")
        channelAdmission(payload.getString("conversationId"))?.let { payload.put("channelGeneration", it) }
        call(executionCommand("decideWait", payload, ids.commandId), lifecycle)
        refreshTask(taskId)
    }
    fun openArtifact(artifactId: String) = launchOperation {
        val selection = mutable.value.selected
        val artifact = TeamArtifact.parse(execute("readArtifact", JSONObject().put("artifactId", artifactId), lifecycle))
        mutable.update { if (it.selected == selection) it.copy(artifact = artifact) else it }
    }
    fun closeArtifact() { mutable.update { it.copy(artifact = null) } }
    /** One revision of a document ([revision] null: the newest). Reading checks the current Team membership every time. */
    suspend fun readArtifact(artifactId: String, revision: Long? = null): TeamArtifact = onModel {
        TeamArtifact.parse(execute("readArtifact", JSONObject().put("artifactId", artifactId).apply { if (revision != null) put("revision", revision) }, lifecycle))
    }
    suspend fun listArtifactRevisions(artifactId: String): TeamArtifactRevisions = onModel { TeamArtifactRevisions.parse(execute("listArtifactRevisions", JSONObject().put("artifactId", artifactId), lifecycle)) }
    /** Saves [draft] as the revision after [expectedRevision], or saves nothing. The same [operationId] sent again repeats the same request. */
    suspend fun reviseArtifact(artifactId: String, expectedRevision: Long, operationId: String, draft: TeamDocumentDraft) {
        onModel { execute("reviseArtifact", JSONObject().put("artifactId", artifactId).put("expectedRevision", expectedRevision).put("operationId", operationId).put("document", draft.json()), lifecycle) }
    }
    /** What a task did outside the Chat. Only its requester and the Bot's maintainer may ask. */
    suspend fun listOperations(taskId: String): List<TeamTaskOperation> = onModel { TeamTaskOperation.list(execute("listOperations", JSONObject().put("taskId", taskId), lifecycle)) }
    /** The maintainer states what happened to an action nobody could verify. The task is read again either way: a refusal often means it has moved. */
    suspend fun resolveOperation(taskId: String, operationId: String, happened: Boolean) {
        onModel {
            try { execute("resolveOperation", JSONObject().put("taskId", taskId).put("operationId", operationId).put("resolution", if (happened) "succeeded" else "failed"), lifecycle) }
            finally { refreshTask(taskId) }
        }
    }
    /** A Bot's shared list as it is now. It is read on demand: the list is not part of the message stream. */
    suspend fun readList(sharedBotId: String): TeamSharedList = onModel { TeamSharedList.parse(execute("readList", JSONObject().put("sharedBotId", sharedBotId), lifecycle)) }
    /** Saves [changes] on top of [expectedDataRevision], or saves nothing. The same [operationId] sent again repeats the same request, so a save whose answer was lost is not applied twice. */
    /** A page of the list's history, newest first; [beforeRevision] is the oldest revision of the page before. */
    suspend fun listHistory(sharedBotId: String, beforeRevision: Long? = null): TeamSharedListHistory = onModel {
        val payload = JSONObject().put("sharedBotId", sharedBotId); if (beforeRevision != null) payload.put("beforeRevision", beforeRevision)
        TeamSharedListHistory.parse(execute("listHistory", payload, lifecycle))
    }
    /**
     * A page of a Bot's auto-reply log, newest verdict first, for the person who maintains the Bot (anyone else is refused: `MAINTAINER_REQUIRED`). [conversationId] asks
     * for one Chat; [cursor] is the `nextCursor` of the page before; the service gives at most [TeamExecutionContract.TRIAGE_LIMIT] rows.
     */
    suspend fun listTriage(sharedBotId: String, conversationId: String? = null, cursor: String? = null, limit: Int = TeamTriageRules.PAGE): TeamTriagePage = onModel {
        val payload = JSONObject().put("sharedBotId", sharedBotId).put("limit", limit)
        if (conversationId != null) payload.put("conversationId", conversationId)
        if (cursor != null) payload.put("cursor", cursor)
        TeamTriagePage.parse(execute("listTriage", payload, lifecycle))
    }
    suspend fun listChatSchedules(destination: TeamChatScheduleScope, after: String? = null): TeamChatSchedulePage = onModel {
        val payload = destination.payload().put("summary", true).apply { after?.let { put("after", it) } }
        val result = chatScheduleRequest(destination, executionCommand("listChatSchedules", payload))
        val rows = result.getJSONArray("schedules").objects().map(TeamChatSchedule::parse)
        val next = result.opt("nextCursor").takeUnless { it == JSONObject.NULL }
        if (rows.any { it.conversationId != destination.conversationId } ||
            next != null && (!validTeamScheduleCursor(next) || next == after)) throw TeamMessageFailure("INVALID_DATA")
        TeamChatSchedulePage(rows.map(TeamChatSchedule::summary), next as? String)
    }
    suspend fun readChatSchedule(destination: TeamChatScheduleScope, scheduleId: String): TeamChatSchedule? = onModel {
        val payload = destination.payload().put("scheduleId", scheduleId)
        val result = chatScheduleRequest(destination, executionCommand("listChatSchedules", payload))
        val rows = result.getJSONArray("schedules")
        if (rows.length() == 0) return@onModel null
        if (rows.length() != 1) throw TeamMessageFailure("INVALID_DATA")
        val schedule = TeamChatSchedule.parse(rows.getJSONObject(0))
        if (schedule.id != scheduleId || schedule.conversationId != destination.conversationId) throw TeamMessageFailure("INVALID_DATA")
        schedule
    }
    suspend fun changeChatSchedule(destination: TeamChatScheduleScope, schedule: TeamChatSchedule, action: TeamChatScheduleAction,
        draft: TeamChatScheduleDraft? = null): TeamChatSchedule = onModel {
        if (schedule.conversationId != destination.conversationId || action !in schedule.actions() ||
            (action == TeamChatScheduleAction.Update) != (draft != null)) throw TeamMessageFailure("INVALID_INPUT")
        val payload = destination.payload().put("scheduleId", schedule.id).put("expectedRevision", schedule.revision)
            .put("action", action.wireValue)
        draft?.writeTo(payload)
        val commandId = teamScheduleChangeCommandId(uid, teamId, generation, payload)
        val command = executionCommand("changeChatSchedule", payload, commandId)
        val updated = TeamChatSchedule.parse(chatScheduleRequest(destination, command).getJSONObject("schedule"))
        if (updated.id != schedule.id || updated.conversationId != destination.conversationId) throw TeamMessageFailure("INVALID_DATA")
        updated
    }
    private suspend fun chatScheduleRequest(destination: TeamChatScheduleScope, command: JSONObject): JSONObject {
        val id = destination.conversationId
        val current = mutable.value.cache?.conversations?.find { it.id == id }?.chatScheduleScope(uid)
        if (current != destination || !selectionCurrent(lifecycle, selectionEpoch, id)) throw TeamMessageFailure("CONVERSATION_REQUIRED")
        val response = call(command, lifecycle, sourceConversation = id)
        if (mutable.value.cache?.conversations?.find { it.id == id }?.chatScheduleScope(uid) != destination) {
            throw TeamMessageFailure("CONVERSATION_REQUIRED")
        }
        return response
    }
    /**
     * Looks the verdicts of these tasks of a Bot DM up in the Bot's log, once each, for [TeamMessagingState.triageReasons]. The reason of a silence is a courtesy: a log
     * that cannot be read, or a task with no row in it, leaves the line that says the Bot did not reply as it was. Only ever asked for by the Bot's maintainer.
     */
    suspend fun loadTriageReasons(sharedBotId: String, conversationId: String, taskIds: List<String>) {
        onModel {
            val fresh = taskIds.filter { it !in triageLooked && it !in mutable.value.triageReasons }
            if (!active || fresh.isEmpty()) return@onModel
            triageLooked += fresh
            val life = lifecycle
            val found = try {
                TeamTriageSearch.lookup(conversationId, fresh) { ids ->
                    if (!active || life != lifecycle) throw CancellationException()
                    val payload = JSONObject().put("sharedBotId", sharedBotId)
                        .put("conversationId", conversationId).put("taskIds", JSONArray(ids))
                    TeamTriagePage.parse(execute("listTriage", payload, life))
                }
            }
                // A search that was cut short by the screen asking again is not a look: the next one looks for these.
                catch (cancelled: CancellationException) { triageLooked -= fresh.toSet(); throw cancelled }
            if (!active || life != lifecycle || found.isEmpty()) return@onModel
            mutable.update { it.copy(triageReasons = it.triageReasons + found) }
        }
    }
    /**
     * The replies of a Bot that wait for the person who maintains it, as it made them (anyone else is refused: `MAINTAINER_REQUIRED`): in one Chat when [conversationId] is given,
     * else in every Chat of the Team. The service keeps a held reply where only its maintainer can read it, so this is the one way a client sees one.
     */
    suspend fun listHeldReplies(sharedBotIds: List<String>, conversationId: String? = null): List<TeamHeldReply> = onModel {
        TeamHeldAnswer.parse(execute("listHeldReplies", TeamHeldRules.listPayload(sharedBotIds, conversationId), lifecycle))
    }
    /**
     * Lets a held reply go, as the Bot made it or with [text] as the maintainer changed it to. [commandId] is made once per decision by the caller: sending it again repeats the same
     * command, so an approval whose answer was lost is answered again and not decided twice. A reply that is no longer held is refused with `REPLY_APPROVED`, `REPLY_REJECTED`,
     * `REPLY_EXPIRED` or `REPLY_SUPERSEDED`, for whichever came first.
     */
    suspend fun approveReply(taskId: String, text: String?, commandId: String): TeamHeldDecision = onModel {
        TeamHeldDecision.parse(call(executionCommand("approveReply", TeamHeldRules.approvePayload(taskId, text), commandId), lifecycle))
    }
    /** Drops a held reply: nothing is posted. Refused like an approval when the reply is no longer held. */
    suspend fun rejectReply(taskId: String, commandId: String): TeamHeldDecision = onModel {
        TeamHeldDecision.parse(call(executionCommand("rejectReply", TeamHeldRules.rejectPayload(taskId), commandId), lifecycle))
    }
    suspend fun writeList(sharedBotId: String, operationId: String, expectedDataRevision: Long, changes: List<TeamSharedListChange>) {
        onModel { execute("writeList", JSONObject().put("sharedBotId", sharedBotId).put("operationId", operationId).put("expectedDataRevision", expectedDataRevision).put("changes", changes.json()), lifecycle) }
    }
    /** Runs a caller's request where the model's own work runs, so it sees the same account, team and generation checks. */
    private suspend fun <T> onModel(block: suspend () -> T): T =
        kotlinx.coroutines.withContext(scope.coroutineContext[kotlin.coroutines.ContinuationInterceptor] ?: kotlin.coroutines.EmptyCoroutineContext) { block() }
    fun create(kind: String, title: String, parties: List<String>, id: String? = null, sharedBotIds: List<String> = emptyList(), shouldOpen: () -> Boolean = { true }, onSuccess: (String) -> Unit) {
        val life = lifecycle
        launchOperation {
            if (!active || life != lifecycle || auth.currentUser?.uid != uid) throw CancellationException()
            if (kind == "dm") throw TeamMessageFailure("FRIEND_REQUIRED")
            requireTeamBotSelections(sharedBotIds, mutable.value.bots)
            if (kind == "bot_dm" && sharedBotIds.size != 1) throw TeamMessageFailure("BOT_SELECTION_STALE")
            val conversationId = id ?: UUID.randomUUID().toString()
            val payload = JSONObject().put("conversationId", conversationId).put("kind", kind).put("title", title).put("participantUids", JSONArray(if (kind == "bot_dm") listOf(uid) else (listOf(uid) + parties).distinct()))
            val intent = if (sharedBotIds.isNotEmpty()) executionCommand("createConversation", payload.put("sharedBotIds", JSONArray(sharedBotIds)), conversationId)
                else payload.put("action", "create").put("teamId", teamId).put("generation", generation)
            commit(life) { if (it.creation != null) throw TeamMessageFailure("CREATION_PENDING"); it.copy(creation = intent) }
            if (shouldOpen()) { select(conversationId); onSuccess(conversationId) }
        }
    }
    private fun channelAdmission(conversationId: String): Long? =
        channelAdmission(mutable.value.cache?.conversations?.find { it.id == conversationId })

    private fun channelAdmission(value: TeamMessageConversation?): Long? {
        val conversation = value ?: throw TeamMessageFailure("CONVERSATION_REQUIRED")
        if (conversation.kind != "channel") return null
        return conversation.channelGeneration("user:$uid").takeIf { it > 0 }
            ?: throw TeamMessageFailure("STALE_CHANNEL_MEMBERSHIP")
    }

    private fun botTarget(id: String, explicit: List<String> = emptyList()): SharingTarget {
        val chat = mutable.value.cache?.conversations?.find { it.id == id }
        val recipients = if (chat?.kind == "bot_dm") chat.sharedBotIds else explicit
        return SharingTarget.bot("$teamId/$generation", id, recipients)
    }

    fun automaticTarget(id: String, ids: List<String>): SharingTarget {
        val bots = mutable.value.bots.associateBy { it.sharedBotId }
        return SharingTarget.bot("$teamId/$generation", id, ids).copy(
            audience = com.lingxi.code.safety.Audience.AUTO_REPLY,
            label = ids.joinToString(", ") { bots[it]?.name ?: it },
        )
    }

    /** An answer is always a checked continuation, never a plain reply or a new Bot request. */
    fun queue(operation: String, text: String, messageId: String? = null, replyTo: String? = null, targets: List<String> = emptyList(),
              files: List<TeamDraftFile> = emptyList(), conversationId: String? = null,
              mentionEntities: List<TeamMentionEntity>? = null, formats: List<TeamMessageFormat>? = null, answer: TeamAnswerIntent? = null, onSuccess: () -> Unit = {}) {
        if (mutable.value.submitting) return
        val destination = conversationId ?: mutable.value.selected
        val selection = selectionEpoch
        val life = lifecycle
        val conversation = mutable.value.cache?.conversations?.find { it.id == destination }
        // A normal human message does not require AI permission. Only a separate,
        // recipient-bound grant may opt it into automatic Bot replies.
        val automatic = if (operation == "create" && answer == null && targets.isEmpty() && conversation != null)
            autoReplyRecipients(conversation, mutable.value.bots, uid) else emptyList()
        val explicit = operation == "create" && (answer != null || targets.isNotEmpty() || conversation?.kind == "bot_dm")
        val aiGrant = when {
            explicit -> {
                val target = botTarget(destination, if (answer == null) targets else emptyList())
                if (!SharingConsent.admit(target = target)) return
                SharingConsent.grantId(target) ?: return
            }
            automatic.isNotEmpty() -> SharingConsent.grantId(automaticTarget(destination, automatic))
            else -> null
        }
        val expectedMode = conversation?.channelPosting?.mode?.takeIf { conversation.kind == "channel" && operation == "create" }
        clearSubmissionFailure()
        mutable.update { it.copy(submitting = true) }
        launchOperation(onFailure = { if (selection == selectionEpoch) submissionFailure = it }, onSettled = { mutable.update { it.copy(submitting = false) } }) {
            val carries = operation == "create" && answer == null && files.isNotEmpty()
            if (files.isNotEmpty() && (conversationId == null || !carries || files.size > TeamAttachments.MESSAGE_FILES ||
                files.any { it.state != TeamDraftFile.State.Ready })) throw TeamMessageFailure("INVALID_INPUT")
            if (!selectionCurrent(life, selection, destination) || mutable.value.revoked || destination.isEmpty() ||
                (operation != "recall" && ((text.isBlank() && !carries) || text.toByteArray(Charsets.UTF_8).size > 8192))) throw TeamMessageFailure("INVALID_INPUT")
            val admission = channelAdmission(conversation)
            val state = mutable.value
            if (answer != null) {
                if (operation != "create" || replyTo != answer.questionId || answer.channelGeneration != admission)
                    throw TeamMessageFailure("INVALID_INPUT")
                val task = state.tasks.firstOrNull { it.taskId == answer.taskId }
                if (state.offline || conversation == null || !answer.matches(conversation, task, TeamMemberRef(uid, generation),
                        TeamTaskActions.pendingWaitIds(state.cache?.outbox.orEmpty()), System.currentTimeMillis()))
                    throw TeamMessageFailure("WAIT_CLOSED")
            } else if (replyTo != null && state.cache?.threads?.get(destination)?.messages?.any { it.id == replyTo && it.isRestrictedQuestion } == true) {
                throw TeamMessageFailure("INVALID_INPUT")
            }
            if (files.any { it.channelGeneration != admission }) throw TeamMessageFailure("STALE_CHANNEL_MEMBERSHIP")
            val hasBody = !(carries && text.isBlank())
            if (formats != null && !TeamMessageFormat.valid(formats, text)) throw TeamMessageFailure("INVALID_INPUT")
            val runs = formats?.let { JSONArray(if (hasBody) it.map(TeamMessageFormat::json) else emptyList()) }
            if (answer != null) {
                val changeId = UUID.randomUUID().toString()
                val payload = JSONObject().put("conversationId", destination).put("waitId", answer.waitId).put("messageId", UUID.randomUUID().toString()).put("changeId", changeId).put("text", text)
                admission?.let { payload.put("channelGeneration", it) }
                if (runs != null) payload.put("formats", runs)
                commit(life) { it.copy(outbox = it.outbox + executionCommand("answerWait", payload, changeId).put(LOCAL_AI_GRANT, aiGrant)) }; onSuccess(); refresh()
                return@launchOperation
            }
            val targetsForSubmit = if (operation == "create") {
                val currentConversation = conversation ?: throw TeamMessageFailure("CONVERSATION_REQUIRED")
                val isThreadReply = expectedMode == "posts" && replyTo != null
                if (!currentConversation.canSendInChannel(uid, isThreadReply)) throw TeamMessageFailure("CHANNEL_POSTING_DENIED")
                if (currentConversation.kind == "bot_dm" && currentConversation.sharedBotIds.size != 1) throw TeamMessageFailure("BOT_SELECTION_STALE")
                val selected = if (currentConversation.kind == "bot_dm") currentConversation.sharedBotIds else targets
                requireTeamBotSelections(selected, mutable.value.bots, currentConversation.participants)
                // A group or channel still takes a message for a Bot whose Desktop is off (rule 6); a Bot DM does not.
                TeamBotEntry.requireNewRequest(selected, mutable.value.bots, waitsForHost = currentConversation.kind != "bot_dm")
                selected
            } else emptyList()
            val said = if (carries && text.isBlank()) "" else text
            val intent = JSONObject().put("action", "mutate").put("teamId", teamId).put("generation", generation).put("conversationId", destination).put("messageId", messageId ?: UUID.randomUUID().toString()).put("changeId", UUID.randomUUID().toString()).put("operation", operation).put("text", said)
            admission?.let { intent.put("channelGeneration", it) }
            expectedMode?.let { intent.put("channelMode", it) }
            replyTo?.let { intent.put("replyTo", it) }
            val entities = mentionEntities?.let { JSONArray(it.map { entity -> entity.json() }) }
            if (entities != null) intent.put("mentionEntities", entities)
            if (runs != null) intent.put("formats", runs)
            val command = if (targetsForSubmit.isNotEmpty() || carries) {
                val payload = JSONObject().put("conversationId", intent.getString("conversationId")).put("messageId", intent.getString("messageId")).put("changeId", intent.getString("changeId")).put("text", said).put("targets", JSONArray(targetsForSubmit.distinct().sorted()))
                admission?.let { payload.put("channelGeneration", it) }
                expectedMode?.let { payload.put("channelMode", it) }
                replyTo?.let { payload.put("replyTo", it) }
                if (entities != null) payload.put("mentionEntities", entities)
                if (runs != null) payload.put("formats", runs)
                if (carries) payload.put("attachments", JSONArray(files.map { it.uploadId }))
                teamSubmitTimeZone(conversation, uid, targetsForSubmit)?.let { payload.put("timeZone", it) }
                executionCommand("submit", payload, intent.getString("changeId")).also { command ->
                    if (carries) {
                        command.put("attachmentNames", JSONArray(files.map { it.name }))
                        if (admission != null) command.put("attachmentDrafts", JSONArray(files.map { file ->
                            JSONObject().put("id", file.uploadId).put("name", file.name)
                                .put("mime", file.mime).put("byteLength", file.byteLength)
                                .apply { if (file.voiceMessage) put("voiceMessage", true) }
                        }))
                    }
                }
            } else intent
            if (aiGrant != null) {
                command.put(LOCAL_AI_GRANT, aiGrant)
                if (!explicit && automatic.isNotEmpty()) {
                    outboxPayload(command).put("approvedAutoReplyBotIds", JSONArray(automatic))
                }
            }
            commit(life, destination, if (admission == null) emptyList() else files) { it.copy(outbox = it.outbox + command) }; onSuccess(); refresh()
        }
    }
    fun pause(bot: TeamBotCard) = launchOperation {
        if (!bot.canPause(uid, generation)) throw TeamMessageFailure("MAINTAINER_REQUIRED")
        val intent = executionCommand("pauseSharedBot", JSONObject().put("sharedBotId", bot.sharedBotId).put("expectedRevision", bot.revision), UUID.randomUUID().toString())
        commit(lifecycle) { it.copy(commands = it.commands + intent) }; refresh()
    }
    fun discardCommand(commandId: String) = launchOperation { commit(lifecycle) { cache ->
        val intent = cache.commands.firstOrNull { it.getString("commandId") == commandId } ?: throw TeamMessageFailure("INVALID_INPUT")
        if (!intent.has("error") || intent.optLong("leaseUntil") > System.currentTimeMillis()) throw TeamMessageFailure("MESSAGE_IN_FLIGHT")
        cache.copy(commands = cache.commands.filter { it.getString("commandId") != commandId })
    }; refresh() }
    fun confirmChannelModeRetry(conversationId: String, id: String) = launchOperation {
        val current = mutable.value
        if (current.directoryCached || current.selected != conversationId) throw TeamMessageFailure("CONVERSATION_REQUIRED")
        val conversation = current.cache?.conversations?.firstOrNull { it.id == conversationId && it.kind == "channel" }
            ?: throw TeamMessageFailure("CONVERSATION_REQUIRED")
        val mode = conversation.channelPosting.mode
        val admission = channelAdmission(conversation) ?: throw TeamMessageFailure("STALE_CHANNEL_MEMBERSHIP")
        if (!conversation.canSendInChannel(uid, reply = false)) throw TeamMessageFailure("CHANNEL_POSTING_DENIED")
        val changeId = UUID.randomUUID().toString()
        val messageId = UUID.randomUUID().toString()
        commit(lifecycle) { cache ->
            cache.copy(outbox = cache.outbox.map { value ->
                val payload = outboxPayload(value)
                if (payload.optString("changeId") == id && payload.optString("conversationId") == conversationId &&
                    canRetryChannelMode(value, mode, admission)) retryChannelModeIntent(value, mode, changeId, messageId)
                else value
            })
        }
        refresh()
    }

    suspend fun recoverChannelFiles(conversationId: String, intent: JSONObject): List<TeamChosenFile> {
        val life = lifecycle
        val selection = selectionEpoch
        val owner = uid; val team = teamId; val epoch = generation
        val payload = outboxPayload(intent)
        if (!selectionCurrent(life, selection, conversationId) || payload.optString("conversationId") != conversationId)
            throw CancellationException()
        val uploads = payload.optJSONArray("attachments")?.strings().orEmpty()
        val files = intent.optJSONArray("attachmentDrafts")?.objects().orEmpty()
        if (files.map { it.getString("id") } != uploads) throw TeamMessageFailure("UPLOAD_FAILED")
        val restored = withContext(Dispatchers.IO) {
            files.map { file -> TeamChosenFile(file.getString("name"), file.getString("mime"),
                storage.loadDraftFile(owner, team, epoch, file.getString("id"), file.getInt("byteLength")),
                voiceMessage = file.getString("mime") == "audio/wav" && file.opt("voiceMessage") == true) }
        }
        if (!selectionCurrent(life, selection, conversationId)) throw CancellationException()
        return restored
    }

    private suspend fun removeLocalDraftFiles(ids: List<String>, life: Long) {
        if (ids.isEmpty() || !sessionCurrent(life)) return
        val owner = uid; val team = teamId; val epoch = generation
        withContext(Dispatchers.IO) {
            runCatching { storage.removeDraftFiles(owner, team, epoch, ids) }
        }
    }

    fun discard(id: String) = launchOperation {
        // The files of a message that was refused are no message's: they are given up, so they stop counting against the sender.
        val files = mutable.value.cache?.outbox?.firstOrNull { value -> value.has("error") && value.optJSONObject("payload")?.optString("changeId") == id }?.optJSONObject("payload")?.optJSONArray("attachments")?.strings() ?: emptyList()
        commit(lifecycle) { if (it.outbox.any { value -> (value.optJSONObject("payload")?.getString("changeId") ?: value.getString("changeId")) == id && ((value.optBoolean("attempted") && !value.has("error")) || value.optLong("leaseUntil") > System.currentTimeMillis()) }) throw TeamMessageFailure("MESSAGE_IN_FLIGHT"); it.copy(outbox = it.outbox.filter { value -> (value.optJSONObject("payload")?.getString("changeId") ?: value.getString("changeId")) != id }) }
        removeLocalDraftFiles(files, lifecycle)
        for (uploadId in files) cancelUpload(uploadId)
    }
    fun discardCreation() = launchOperation { commit(lifecycle) { if ((it.creation?.optBoolean("attempted") == true && !it.creation.has("error")) || (it.creation?.optLong("leaseUntil") ?: 0) > System.currentTimeMillis()) throw TeamMessageFailure("MESSAGE_IN_FLIGHT"); it.copy(creation = null) } }
    fun markRead(conversationId: String, seq: Long, automatic: Boolean = false, observed: InboxItem? = null,
                 observedDirectory: TeamDirectoryRead? = null) {
        val ref = InboxRef("team", teamId, conversationId, generation)
        if (!active || !ref.isValid()) return
        if (inbox != null) {
            val row = if (automatic) observed?.takeIf { it.ref == ref } else inbox.snapshot(ref)
            val directory = if (automatic) observedDirectory else mutable.value.authorizedDirectoryReads(inbox.signalRevisions.value)[conversationId]
            val operation = if (directory != null && directory.supersedes(row)) {
                InboxOperation.read(ref, seq, directory.manualRevision, directory.pendingRevision, directory.failureRevision.takeUnless { automatic })
            } else InboxOperation.read(ref, seq, row?.manualUnreadRevision ?: 0, row?.pendingActionRevision, row?.failureRevision.takeUnless { automatic })
            inbox.mutate(operation, automatic = automatic)
            return
        }
        launchOperation {
            val value = call(JSONObject().put("action", "read").put("conversationId", conversationId).put("lastReadSeq", seq), lifecycle).getLong("lastReadSeq")
            mutable.update { it.copy(cache = it.cache?.copy(conversations = it.cache.conversations.map { c -> if (c.id == conversationId) c.copy(lastReadSeq = maxOf(c.lastReadSeq, value), confirmedReadSeq = maxOf(c.confirmedReadSeq, value)) else c })) }
        }
    }
    private fun clearSubmissionFailure() {
        val previous = submissionFailure ?: return
        submissionFailure = null
        mutable.update { if (it.error == previous) it.copy(error = "") else it }
    }

    private fun launchOperation(onFailure: ((String) -> Unit)? = null, onSettled: (() -> Unit)? = null, block: suspend () -> Unit) {
        val life = lifecycle
        pendingOperations++
        scope.launch {
            try { block() }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                if (active && life == lifecycle) {
                    val code = (error as? TeamMessageFailure)?.code ?: "STORAGE_FAILED"
                    onFailure?.invoke(code)
                    mutable.update { it.copy(error = code) }
                    if (losesMessagingWorkspace(code)) invalidate()
                }
            } finally {
                if (life == lifecycle) {
                    // Consumers may inspect the outcome as soon as submitting becomes false.
                    onSettled?.invoke()
                    pendingOperations--
                    maybeRetireDelivery()
                }
            }
        }
    }
    private fun scheduleDeadline() {
        deadline?.cancel(); deadline = null
        val now = System.currentTimeMillis()
        val expirations = listOfNotNull(TeamBotEntry.nextStatusDeadline(mutable.value.bots, now)) + mutable.value.tasks.filter { !it.terminal }.map { it.deadline }
        val next = expirations.filter { it > now }.minOrNull() ?: return
        val life = lifecycle
        if (active) deadline = scope.launch {
            delay(next - now)
            if (!active || life != lifecycle) return@launch
            mutable.update { it.copy(bots = TeamBotEntry.expireStatuses(it.bots, System.currentTimeMillis())) }
            botsDirty = true
            refresh()
        }
    }
    private fun scheduleRetry() {
        retry?.cancel(); retry = null
        if (!active) return
        val cache = mutable.value.cache ?: return
        val pending = (cache.outbox + cache.commands + listOfNotNull(cache.creation)).filter { !it.has("error") }
        // A viewer can lose HTTP access while Firestore stays connected. There may be
        // no outbox item or metadata change to trigger another refresh.
        val deadlines = pending.map { it.optLong("leaseUntil") }.toMutableList()
        if (viewAttached && retryViewerRefresh) deadlines.add(0L)
        if (mutable.value.tasks.any { it.busy }) deadlines.add(System.currentTimeMillis() + 3000)
        val earliest = deadlines.minOrNull() ?: return
        val wait = maxOf(retryDelay, earliest - System.currentTimeMillis()); retryDelay = minOf(30000L, retryDelay * 2)
        retry = scope.launch { delay(wait); refresh() }
    }
    private fun executionCommand(action: String, payload: JSONObject, commandId: String = UUID.randomUUID().toString()) =
        JSONObject().put("schemaVersion", 1).put("commandId", commandId).put("teamId", teamId).put("generation", generation).put("action", action).put("payload", payload)
    // --- files -------------------------------------------------------------------------------------

    /**
     * Uploads one file for one conversation and has it checked (Desktop `uploadAttachment`). Each step has its own stable command id, so a
     * step repeated after a lost answer is the same step. Throws the service's code when the file is refused (`UPLOAD_TYPE_MISMATCH`,
     * `UPLOAD_DIGEST_MISMATCH`, `UPLOAD_QUOTA_EXCEEDED`, …) and `INVALID_SESSION` when this team was closed or the account changed
     * meanwhile: nothing more is sent then.
     */
    suspend fun upload(conversationId: String, uploadId: String, name: String, mime: String, bytes: ByteArray, expectedChannelGeneration: Long? = null, voiceMessage: Boolean = false, onProgress: (Int) -> Unit) = onModel {
        val life = lifecycle
        if (!sessionCurrent(life)) throw TeamMessageFailure("INVALID_SESSION")
        val admission = channelAdmission(conversationId)
        if (admission != expectedChannelGeneration) throw TeamMessageFailure("STALE_CHANNEL_MEMBERSHIP")
        val digest = withContext(Dispatchers.Default) { TeamAttachments.sha256Hex(bytes) }
        val payload = JSONObject().put("conversationId", conversationId).put("uploadId", uploadId)
            .put("name", name).put("mime", mime).put("byteLength", bytes.size).put("sha256", digest)
        admission?.let { payload.put("channelGeneration", it) }
        if (voiceMessage) payload.put("voiceMessage", true)
        val created = insist { call(executionCommand("createUpload", payload, "${uploadId}_c"), life) }
        if (created.optString("state") == "verified") { onProgress(bytes.size); return@onModel }
        if (created.optString("state") != "uploading") throw TeamMessageFailure(created.optString("code").ifEmpty { "UPLOAD_FAILED" })
        val partBytes = TeamAttachments.boundedInt(created.opt("partBytes"), 1..TeamAttachments.PART_BYTES) ?: throw TeamMessageFailure("UPLOAD_FAILED")
        val parts = TeamAttachments.boundedInt(created.opt("parts"), 1..TeamAttachments.MAX_PARTS) ?: throw TeamMessageFailure("UPLOAD_FAILED")
        if (parts != (bytes.size + partBytes - 1) / partBytes) throw TeamMessageFailure("UPLOAD_FAILED")

        val received = mutableSetOf<Int>()
        if (created.has("received")) {
            val indexes = created.optJSONArray("received") ?: throw TeamMessageFailure("UPLOAD_FAILED")
            for (position in 0 until indexes.length()) {
                val index = TeamAttachments.boundedInt(indexes.opt(position), 0 until parts) ?: throw TeamMessageFailure("UPLOAD_FAILED")
                if (!received.add(index)) throw TeamMessageFailure("UPLOAD_FAILED")
            }
        }
        fun partLength(index: Int) = minOf(partBytes, bytes.size - index * partBytes)
        var sent = received.sumOf(::partLength)
        if (sent > 0) onProgress(sent)
        val encoder = Base64.getEncoder()
        for (index in 0 until parts step TeamAttachments.UPLOAD_BATCH_PARTS) {
            val end = minOf(index + TeamAttachments.UPLOAD_BATCH_PARTS, parts)
            val newBytes = (index until end).filterNot(received::contains).sumOf(::partLength)
            if (newBytes == 0) continue
            val data = withContext(Dispatchers.Default) {
                JSONArray().apply {
                    for (part in index until end) {
                        val startByte = part * partBytes
                        put(encoder.encodeToString(bytes.copyOfRange(startByte, startByte + partLength(part))))
                    }
                }
            }
            val payload = JSONObject().put("uploadId", uploadId).put("index", index).put("data", data)
            val command = executionCommand("putUploadParts", payload, "${uploadId}_p$index")
            insist { call(command, life, 90) }
            sent += newBytes
            onProgress(sent)
        }
        val checked = insist { call(executionCommand("finalizeUpload", JSONObject().put("uploadId", uploadId), "${uploadId}_f"), life, 60) }
        if (checked.optString("state") != "verified") throw TeamMessageFailure(checked.optString("code").ifEmpty { "UPLOAD_FAILED" })
    }
    /** Gives up a file that no message carries. Best effort: one that is not given up here ends by itself after a day. */
    suspend fun cancelUpload(uploadId: String) {
        try { onModel {
            val life = lifecycle
            removeLocalDraftFiles(listOf(uploadId), life)
            execute("cancelUpload", JSONObject().put("uploadId", uploadId), life)
        } }
        catch (error: CancellationException) { throw error } catch (_: Exception) { }
    }
    internal data class PreviewSelection(val life: Long, val epoch: Long, val id: String)

    suspend fun previewSelection(id: String): PreviewSelection = onModel {
        PreviewSelection(lifecycle, selectionEpoch, id)
    }

    suspend fun checkPreviewSelection(owner: PreviewSelection) = onModel {
        if (!selectionCurrent(owner.life, owner.epoch, owner.id)) throw CancellationException("Preview is no longer visible")
    }

    /**
     * A file of a message, whole and checked against what the message says it is. Asked of the service every time and kept nowhere:
     * only someone who reads that conversation now is answered.
     */
    suspend fun download(file: TeamMessageAttachment, preview: PreviewSelection? = null): ByteArray = onModel {
        val life = lifecycle
        if (preview != null) checkPreviewSelection(preview)
        val download = TeamAttachments.Download(file)
        suspend fun readPage(index: Int) {
            val payload = JSONObject().put("attachmentId", file.attachmentId).put("index", index)
            if (preview != null) checkPreviewSelection(preview)
            val page = call(executionCommand("readAttachmentParts", payload), life, 90, sourceConversation = preview?.id)
            withContext(Dispatchers.Default) { download.append(page) }
        }
        while (!download.complete) readPage(download.nextIndex)
        withContext(Dispatchers.Default) { download.finish() }
    }
    /** Reuse verified local bytes only after the service confirms the same message, audience and file. */
    suspend fun submitVoice(id: String, bot: String, text: String): String = onModel {
        if (!SharingConsent.admit(target = botTarget(id, listOf(bot)))) throw TeamMessageFailure("AI_CONSENT_REQUIRED")
        val state = mutable.value
        val conversation = state.cache?.conversations?.singleOrNull { it.id == id && it.kind == "bot_dm" }
        check(validCallText(text) && !state.offline && !state.revoked && state.selected == id &&
            conversation?.sharedBotIds?.singleOrNull() == bot && state.bots.any { it.sharedBotId == bot && it.selectable && it.ready })
        val key = UUID.randomUUID().toString()
        val payload = JSONObject().put("messageId", key).put("changeId", key).put("conversationId", id)
            .put("targets", JSONArray().put(bot)).put("voiceTurn", true).put("text", text.trim())
        val receipts = call(executionCommand("submit", payload, key), lifecycle, sourceConversation = id).getJSONArray("tasks")
        check(receipts.length() == 1)
        receipts.getJSONObject(0).getString("taskId").also { check(it.isNotBlank()) }
    }

    suspend fun cancelVoice(id: String, task: String) = onModel {
        check(!mutable.value.offline && !mutable.value.revoked && mutable.value.selected == id)
        call(executionCommand("cancelTask", JSONObject().put("taskId", task)), lifecycle, sourceConversation = id)
        Unit
    }

    suspend fun authorizeVoicePlayback(file: TeamMessageAttachment, messageId: String) = onModel {
        val life = lifecycle
        val epoch = selectionEpoch
        val id = mutable.value.selected
        if (id.isEmpty() || mutable.value.offline || !selectionCurrent(life, epoch, id)) throw TeamMessageFailure("INVALID_SESSION")
        val payload = JSONObject().put("attachmentId", file.attachmentId).put("index", 0).put("metadataOnly", true)
        val grant = call(executionCommand("readAttachmentParts", payload), life, sourceConversation = id)
        if (!selectionCurrent(life, epoch, id) || mutable.value.offline ||
            grant.optString("attachmentId") != file.attachmentId || grant.optString("messageId") != messageId ||
            grant.optString("conversationId") != id || grant.optString("sha256") != file.sha256 ||
            grant.optInt("byteLength") != file.byteLength) throw TeamMessageFailure("ATTACHMENT_REVOKED")
    }

    suspend fun retryReplyVoice(taskId: String, changeId: String, conversationId: String) = onModel {
        if (mutable.value.selected != conversationId || mutable.value.offline) throw TeamMessageFailure("INVALID_SESSION")
        if (!SharingConsent.admit(target = botTarget(conversationId))) throw TeamMessageFailure("AI_CONSENT_REQUIRED")
        execute("retryReplyVoice", JSONObject().put("taskId", taskId).put("changeId", changeId), lifecycle)
        Unit
    }

    suspend fun revokeAttachment(attachmentId: String, conversationId: String = mutable.value.selected) = onModel {
        val payload = JSONObject().put("attachmentId", attachmentId).put("changeId", UUID.randomUUID().toString())
        channelAdmission(conversationId)?.let { payload.put("channelGeneration", it) }
        execute("revokeAttachment", payload, lifecycle)
        Unit
    }
    /** A step of an upload: tried again, a little later each time, unless the answer will not change by asking again. */
    private suspend fun insist(step: suspend () -> JSONObject): JSONObject {
        var attempt = 0
        while (true) {
            try { return step() }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                if (attempt >= 3 || TeamAttachments.isFinal((error as? TeamMessageFailure)?.code.orEmpty())) throw error
                delay(uploadRetryMs shl attempt); attempt++
            }
        }
    }
    /** The first pause before a step of an upload is tried again; a test shortens it. */
    internal var uploadRetryMs = 500L

    private suspend fun execute(action: String, payload: JSONObject, life: Long) = call(executionCommand(action, payload), life)
    suspend fun dataset(conversationId: String, body: JSONObject, from: String = conversationId): JSONObject {
        if (!com.lingxi.code.distribution.datasetManagement) throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        return call(body, lifecycle, dataConversation = conversationId, sourceConversation = from)
    }

    /** Only native permission and proposal controls use this API. Never dispatch guest packets here. */
    suspend fun conversationData(conversationId: String, request: JSONObject): JSONObject {
        require(request.optString("action") in setOf("list", "decide", "access"))
        val body = objectOf("action" to "conversationData", "teamId" to teamId, "generation" to generation,
            "conversationId" to conversationId, "request" to request)
        return call(body, lifecycle, dataConversation = conversationId).also {
            if (request.optString("action") == "access") dataAccessRevision.value++
        }
    }

    fun canRecoverCard(key: VisualizationBundleKey): Boolean {
        if (!teamWatchCurrent(lifecycle) || key.uid != uid || key.team != teamId || key.generation != generation ||
            !selectionCurrent(lifecycle, selectionEpoch, key.conversation)) return false
        val row = mutable.value.cache?.conversations?.firstOrNull { it.id == key.conversation } ?: return false
        return row.kind != "channel" || row.channelGeneration("user:$uid") == key.channelGeneration
    }

    suspend fun visualization(conversationId: String, body: JSONObject, from: String = conversationId): JSONObject =
        call(body, lifecycle, seconds = 45, dataConversation = conversationId, visualization = true, sourceConversation = from)

    fun observeVisualization(conversation: String, message: String, version: String): () -> Unit {
        val card = VisualizationCard(conversation, message, version)
        val epoch = selectionEpoch
        visibleVisualizations[card] = (visibleVisualizations[card] ?: 0) + 1
        return detach@{
            if (epoch != selectionEpoch) return@detach
            val count = visibleVisualizations[card] ?: 0
            if (count > 1) visibleVisualizations[card] = count - 1 else visibleVisualizations.remove(card)
            if (visibleVisualizations.keys.none { it.conversation == conversation }) visualizationLeases.remove(conversation)
        }
    }

    suspend fun checkVisualization(conversation: String, message: String, version: String) {
        val card = VisualizationCard(conversation, message, version)
        val life = lifecycle
        val epoch = selectionEpoch
        visualizationChecks.withLock {
            if (!selectionCurrent(life, epoch, conversation)) throw CancellationException()
            val clock = android.os.SystemClock.elapsedRealtime()
            val saved = visualizationLeases[conversation]?.takeIf { it.expiresAt > clock }
            val results = saved?.results ?: buildMap {
                val visible = visibleVisualizations.keys.filter { it.conversation == conversation }
                for (batch in visible.chunked(40)) {
                    val response = visualization(conversation, objectOf("action" to "checkBatch",
                        "cards" to JSONArray(batch.map { objectOf("message" to it.message, "version" to it.version) })))
                    val active = response.getJSONArray("active")
                    if (active.length() != batch.size) throw TeamMessageFailure("INVALID_DATA")
                    batch.forEachIndexed { index, key -> put(key, active.getBoolean(index)) }
                }
            }.also { checked ->
                if (visibleVisualizations.keys.any { it.conversation == conversation }) {
                    visualizationLeases[conversation] = VisualizationLease(android.os.SystemClock.elapsedRealtime() + 12000, checked)
                }
            }
            if (results[card] == false) throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        }
    }

    fun datasetShareDestination(conversationId: String): Pair<JSONObject, Long> =
        JSONObject().put("team", teamId).put("conversation", conversationId) to generation

    suspend fun roomRequest(id: String, channel: Long?, join: Boolean): JSONObject {
        val request = JSONObject().put("action", if (join) "joinRoom" else "capabilities")
        if (join) request.put("teamId", teamId).put("generation", generation)
            .put("conversationId", id).put("channelGeneration", channel)
        return call(request, lifecycle, sourceConversation = id, room = true)
    }

    private suspend fun call(input: JSONObject, life: Long, seconds: Long = 20, dataConversation: String? = null,
        visualization: Boolean = false, sourceConversation: String? = dataConversation, room: Boolean = false, queuedDelivery: Boolean = false,
    ): JSONObject {
        val owner = uid
        val dataSelection = selectionEpoch
        val user = auth.currentUser
        if (!active || life != lifecycle || user?.uid != owner) throw TeamMessageFailure("INVALID_SESSION")
        val token = requireNotNull(TeamHttp.idToken(auth, user))
        if (!active || life != lifecycle || auth.currentUser?.uid != owner) throw TeamMessageFailure("INVALID_SESSION")
        if (sourceConversation != null && !selectionCurrent(life, dataSelection, sourceConversation)) throw TeamMessageFailure("CONVERSATION_REQUIRED")
        if (!SharingConsent.acceptedTerms()) throw TeamMessageFailure("AI_CONSENT_REQUIRED")
        val body = JSONObject(input.toString())
        val action = body.optString("action")
        val payload = outboxPayload(body)
        val automatic = payload.optJSONArray("approvedAutoReplyBotIds")?.strings().orEmpty()
        val grant = body.remove(LOCAL_AI_GRANT) as? String
        val targets = payload.optJSONArray("targets")?.strings().orEmpty()
        val needsAi = grant != null || action == "answerWait" ||
            (action == "decideWait" && payload.optString("decision") == "approve") ||
            (action == "changeChatSchedule" && payload.optString("action") in setOf("update", "resume")) ||
            (action in setOf("setConversationAutoReply", "submit") && targets.isNotEmpty()) ||
            automatic.isNotEmpty()
        if (needsAi) {
            val id = payload.optString("conversationId")
            val target = if (automatic.isEmpty()) botTarget(id, targets) else automaticTarget(id, automatic)
            val allowed = if (queuedDelivery) {
                com.lingxi.code.safety.validQueuedGrant(grant, SharingConsent.grantId(target))
            } else SharingConsent.admit(target = target)
            if (!allowed) throw TeamMessageFailure("AI_CONSENT_REQUIRED")
        }
        if (visualization) {
            body.put("teamId", teamId).put("generation", generation).put("conversationId", dataConversation)
        } else if (!room && dataConversation == null) {
            body.put("teamId", teamId).put("generation", generation)
        }
        if (body.has("schemaVersion")) TeamExecutionContract.validate(body)
        val bindingRequest = if (visualization && body.optString("action") == "data") body.optJSONObject("request") else null
        val waitForChanges = bindingRequest != null && bindingRequest.optString("action") == "changes" && bindingRequest.optBoolean("wait")
        val path = when {
            // A waiting `changes` check is held open by the server, so it has its own route and function.
            room -> "voice"
            waitForChanges -> "visualization-watch"
            visualization -> "visualizations"
            dataConversation != null -> "datasets"
            else -> "messages"
        }
        val result = TeamHttp.request("$apiRoot/v1/teams/$path", token, body, seconds, waitForChanges = waitForChanges)
        if (!active || life != lifecycle || auth.currentUser?.uid != owner) throw TeamMessageFailure("INVALID_SESSION")
        if (sourceConversation != null && !selectionCurrent(life, dataSelection, sourceConversation)) throw TeamMessageFailure("CONVERSATION_REQUIRED")
        return result
    }
}

/** A Firestore timestamp as epoch milliseconds; null for any other value (the strict `lastMessage.at` rule). */
internal fun firestoreMillis(value: Any): Long? = (value as? Timestamp)?.let { it.seconds * 1000 + it.nanoseconds / 1_000_000 }

internal fun retryDirectoryReads(error: Throwable): Boolean = when (error) {
    is java.io.IOException, is com.google.firebase.FirebaseNetworkException -> true
    is TeamMessageFailure -> error.status !in setOf(401, 403, 409) &&
        (error.code == "SERVICE_UNAVAILABLE" || error.status == 429 || (error.status ?: 0) >= 500)
    else -> false
}
