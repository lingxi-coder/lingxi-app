package com.lingxi.code.inbox

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.lingxi.code.push.AccountFirestoreCache
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import com.lingxi.code.teams.TEAMS_API_ROOT
import com.lingxi.code.teams.TeamHttp
import com.lingxi.code.teams.TeamMessageFailure
import com.lingxi.code.settings.NotificationPrefsStore
import com.lingxi.code.settings.allowsInboxKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

internal data class InboxState(
    val uid: String? = null,
    val rows: List<InboxItem> = emptyList(),
    val loading: Boolean = false,
    val hasMore: Boolean = false,
    val cached: Boolean = false,
    val failed: Boolean = false,
    val writeError: String? = null,
    val rejected: Boolean = false,
    val dmReceipts: Boolean = false,
    val syncAssistant: Boolean = false,
    val online: Boolean = false,
    val readBatchReady: Boolean = false,
    val readBatchBusy: Boolean = false,
)

internal data class InboxSignalRevisions(val epoch: Long, val shards: Map<String, Long>)
private data class InboxRowSignal(val revision: Long, val historyFloor: Long?, val changes: List<Change>) {
    data class Change(val key: String, val revision: Long)
}

/** A 400 INVALID_INPUT is returned before the server begins applying the read batch.
 * Narrow only that rejected prefix. Timeouts and ambiguous outcomes keep the original operations. */
internal class InboxWriteBatcher {
    private var limit = 50

    fun next(queue: List<InboxOperation>): List<InboxOperation> {
        val first = queue.firstOrNull() ?: return emptyList()
        if (first.action != "markRead") return listOf(first)
        return queue.asSequence().takeWhile { it.action == "markRead" }
            .distinctBy { it.ref.key }.take(limit).toList()
    }

    fun splitRejected(size: Int, failure: TeamMessageFailure): Boolean {
        if (size <= 1 || failure.status != 400 || failure.code != "INVALID_INPUT") return false
        limit = size / 2
        return true
    }

    fun completed() { limit = 50 }
}

internal class InboxController private constructor(
    private val context: Context,
    private val auth: FirebaseAuth,
    private val db: FirebaseFirestore,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    internal val store = InboxStorage(context)
    internal val notifications = NotificationsModel(context, scope, ::request)
    private val mutable = MutableStateFlow(InboxState())
    val state = mutable.asStateFlow()
    private val projection = MutableStateFlow<Map<String, InboxItem>>(emptyMap())
    private val displayedProjection = MutableStateFlow<Map<String, InboxItem>>(emptyMap())
    val projectedRows = displayedProjection.asStateFlow()
    private val signals = MutableStateFlow<InboxSignalRevisions?>(null)
    val signalRevisions = signals.asStateFlow()
    private var signalEpoch = 0L
    private var lastServerShards: Map<String, Long>? = null
    private var listVersions: Map<String, Long>? = null
    private var listSignals: Map<String, InboxRowSignal>? = null
    private val changedRowKeys = mutableSetOf<String>()
    private var rowGap = false
    private var rowRetryAt = 0L
    private var rowPatchJob: Job? = null
    private var loadedPages = 0
    private var listRequest = 0L
    private val badgeCount = MutableStateFlow(0)
    private val teamUnreadTotals = MutableStateFlow(TeamUnreadTotals())
    private var teamUnreadRefresh: Job? = null
    private var teamFullRefresh = false
    private var teamBaselineExpired = false
    private val dirtyTeams = mutableSetOf<String>()
    private var writingTeams = emptySet<String>()
    private var teamSignalRevisions: Map<String, Long>? = null
    private var dmReceiptsRevision: Long? = null
    private val receiptWrites = Mutex()
    private val localAssistant = MutableStateFlow<List<InboxItem>>(emptyList())
    private val otherAssistant = MutableStateFlow<List<InboxItem>>(emptyList())
    private val pending = MutableStateFlow(InboxOutboxSnapshot())
    private val deviceIdSeed = runCatching { com.lingxi.code.push.PushRegistration.identity(context).id }
        .getOrElse { java.util.UUID.randomUUID().toString() }
    val localSourceId: String get() = deviceIdSeed
    private var owner: String? = null
    private var loadJob: Job? = null
    private var drainJob: Job? = null
    private var drainTimer: Job? = null
    private val outboxLock = Mutex()
    private var refreshJob: Job? = null
    private var syncJob: Job? = null
    private var syncRequested = false
    private var presenceJob: Job? = null
    private var activeAssistantLookup: Job? = null
    private var presenceOwner: Any? = null
    private val primedRefs = mutableSetOf<InboxRef>()
    private var cloudQuery = InboxQuery(category = "messages")
    private var next: InboxCursor? = null
    private var cloudItems = emptyList<InboxItem>()
    private val verifiedAt = mutableMapOf<InboxRef, Long>()
    private var cloudLeaseJob: Job? = null
    private var cloudRenewalJob: Job? = null
    private var lastCloudRenewalAttempt = 0L
    private var authorityEpoch = 0L
    private var accountEpoch = 0L
    private val noticeAccess = MutableStateFlow(0L)
    val noticeAccessChanges = noticeAccess.asStateFlow()
    private var accountVerifiedAt = 0L
    private val registrations = mutableListOf<ListenerRegistration>()
    private var assistantConsent = AssistantConsent()
    private val consentWrites = Mutex()
    private val cacheWrites = Mutex()
    private var changingConsent = false
    private var consentReady = false
    private var conversationChoices = emptyMap<String, AssistantConversationConsent>()
    private var networkOnline = false
    private var readBatchJob: Job? = null
    private val remoteEnabled get() = assistantConsent.enabled
    private val pendingReadKeys = mutableSetOf<String>()
    private val _foreground = MutableStateFlow(false)
    private val _activeKey = MutableStateFlow<String?>(null)
    private val _alert = MutableStateFlow<InboxAlertPresentation?>(null)
    val alert = _alert.asStateFlow()
    private val assistantSources = mutableMapOf<String, AssistantCatalogEntry>()
    private var localOwner: String = ""
    private val assistantPublisher = InboxAssistantPublisher(store, ::request, notifications::privateNoticeVersions)

    val badge = badgeCount.asStateFlow()
    val teamUnread = combine(teamUnreadTotals, projection, pending) { totals, rows, queue ->
        totals.badges(rows, queue.entries)
    }
        .stateIn(scope, SharingStarted.Eagerly, emptyMap())
    val teamBadge = teamUnread.map { byTeam ->
        ConversationUnread(byTeam.values.sumOf { it.count }.coerceAtMost(100), byTeam.values.any { it.manual })
    }.stateIn(scope, SharingStarted.Eagerly, ConversationUnread(0))

    init {
        changeAccount(auth.currentUser?.uid)
        auth.addAuthStateListener { changeAccount(it.currentUser?.uid) }
        scope.launch {
            com.lingxi.code.connectivity.ConnectivityObserver(context).isOnline.collect { connected ->
                networkOnline = connected
                notifications.networkChanged(connected)
                mutable.update { it.copy(online = connected) }
                if (!connected) clearSignalAuthority()
                else if (owner != null) {
                    if (rowGap || changedRowKeys.isNotEmpty()) {
                        rowRetryAt = 0
                        scheduleRowPatch()
                    } else if (state.value.failed ||
                        !isCloudInboxLeaseFresh(accountVerifiedAt, System.currentTimeMillis())) refreshSoon()
                }
                scheduleCloudRenewal()
            }
        }
        scope.launch {
            combine(localAssistant, otherAssistant, pending) { _, _, _ -> Unit }.collect { publishRows() }
        }
    }

    fun show(query: InboxQuery) {
        val serverQuery = query.copy(search = query.searchPrefix)
        if (cloudQuery != serverQuery) {
            cloudQuery = serverQuery
            resetRowSync()
            cloudItems = emptyList()
            next = null
            load(reset = true, allowCache = true)
        } else if (state.value.failed) {
            retry()
        }
        publishRows()
    }

    fun nextPage() {
        if (!state.value.loading && next != null) load(reset = false, allowCache = true)
    }

    fun retry() {
        load(reset = true, allowCache = true)
        scheduleDrain(0)
        publishAssistant()
    }

    private fun changeAccount(uid: String?) {
        if (owner == uid && localOwner.isNotEmpty()) return
        val listenerEpoch = ++accountEpoch
        owner = uid
        cloudQuery = InboxQuery(category = "messages")
        localOwner = uid ?: "local:$deviceIdSeed"
        notifications.accountChanged(uid, localOwner)
        registrations.forEach(ListenerRegistration::remove)
        registrations.clear()
        loadJob?.cancel()
        refreshJob?.cancel()
        resetRowSync()
        listSignals = null
        next = null
        drainJob?.cancel()
        drainTimer?.cancel()
        syncJob?.cancel()
        syncRequested = false
        presenceJob?.cancel()
        activeAssistantLookup?.cancel()
        pendingReadKeys.clear()
        cloudLeaseJob?.cancel()
        cloudRenewalJob?.cancel()
        readBatchJob?.cancel()
        readBatchJob = null
        lastCloudRenewalAttempt = 0
        verifiedAt.clear()
        authorityEpoch++
        noticeAccess.value++
        accountVerifiedAt = 0
        badgeCount.value = 0
        teamUnreadRefresh?.cancel()
        teamFullRefresh = false
        teamBaselineExpired = false
        dirtyTeams.clear()
        writingTeams = emptySet()
        teamSignalRevisions = null
        teamUnreadTotals.value = TeamUnreadTotals()
        dmReceiptsRevision = null
        pending.value = InboxOutboxSnapshot()
        cloudItems = emptyList()
        projection.value = emptyMap()
        displayedProjection.value = emptyMap()
        lastServerShards = null
        clearSignalAuthority()
        primedRefs.clear()
        localAssistant.value = emptyList()
        otherAssistant.value = emptyList()
        assistantConsent = AssistantConsent()
        consentReady = false
        conversationChoices = emptyMap()
        mutable.value = InboxState(uid = uid, loading = uid != null, online = networkOnline)
        _alert.value = null
        _activeKey.value = null
        activeRef = null
        presenceOwner = null
        next = null
        assistantSources.entries.removeIf { it.value.route.hostId != null }
        refreshAssistantLocal()
        if (uid == null) return
        refreshPresence()
        scope.launch {
            outboxLock.withLock {
                if (!valid(uid) || listenerEpoch != accountEpoch) return@launch
                val (queue, rejected) = withContext(Dispatchers.IO) { store.outbox(uid) to store.hasRejected(uid) }
                if (!valid(uid) || listenerEpoch != accountEpoch) return@launch
                pending.value = queue
                mutable.update { it.copy(rejected = rejected) }
            }
            val (consent, choices) = withContext(Dispatchers.IO) { store.consent(uid) to store.conversationConsents(uid) }
            if (!valid(uid) || listenerEpoch != accountEpoch) return@launch
            if (consent.revision >= assistantConsent.revision) assistantConsent = consent
            conversationChoices = choices + conversationChoices
            consentReady = true
            mutable.update { it.copy(syncAssistant = remoteEnabled) }
            assistantSources.values.filter { it.route.local != null }.forEach(::reconcileAssistantActions)
            publishRows()
            launch { restoreReadBatch(uid) }
            publishAssistant()
            scheduleDrain(0)
            launch { receiptWrites.withLock { refreshReceipts(uid) } }
        }
        AccountFirestoreCache.observe(db, this, { it.detachCache() }) { it.rebindCache() }
        installSubscriptions(uid, listenerEpoch)
        load(reset = true, allowCache = true)
    }

    private fun detachCache() {
        registrations.forEach(ListenerRegistration::remove)
        registrations.clear()
    }

    private fun rebindCache() {
        val uid = owner ?: return
        if (!valid(uid)) return
        detachCache()
        installSubscriptions(uid, accountEpoch)
    }

    private fun installSubscriptions(uid: String, listenerEpoch: Long) {
        val root = AccountFirestoreCache.resolve(db).collection("users").document(uid)
        registrations += root.collection("notificationBadges").limit(16).addSnapshotListener(MetadataChanges.INCLUDE) { snapshot, error ->
            if (!valid(uid) || listenerEpoch != accountEpoch) return@addSnapshotListener
            if (error?.code in firestoreAuthorityErrors) invalidateCloud(uid)
            else if (error != null) notifications.listenerUnavailable()
            else if (snapshot?.metadata?.isFromCache == true) notifications.cachedBadges()
            else if (snapshot?.metadata?.isFromCache == false && !snapshot.metadata.hasPendingWrites()) {
                notifications.badges(snapshot.documents.associate { doc ->
                    val exactSeen = mutableSetOf<String>()
                    val changes = (doc.get("changes") as? List<*>)?.mapNotNull { value ->
                        val change = value as? Map<*, *> ?: return@mapNotNull null
                        val id = change["id"] as? String ?: return@mapNotNull null
                        val state = change["state"] as? String ?: return@mapNotNull null
                        if (state == "seen" && (change["seenAt"] as? Number)?.toLong()?.let { it >= 0 } == true) exactSeen.add(id)
                        id to state
                    }?.toMap()
                    doc.id to NotificationShard(doc.getLong("count") ?: 0, doc.getLong("revision") ?: 0, changes, exactSeen)
                })
            }
        }
        registrations += root.collection("inboxSignals").limit(16).addSnapshotListener(MetadataChanges.INCLUDE) { snapshot, error ->
            if (!valid(uid) || listenerEpoch != accountEpoch) return@addSnapshotListener
            if (error != null) {
                if (error.code in firestoreAuthorityErrors) invalidateCloud(uid)
                return@addSnapshotListener
            }
            if (snapshot?.metadata?.isFromCache == false) {
                val teamSignals = snapshot.documents.associate { doc ->
                    doc.id to TeamUnreadSignal(doc.getLong("teamUnreadRevision") ?: 0, doc.getString("teamSourceId"))
                }
                val change = teamUnreadChanges(teamSignalRevisions, teamSignals)
                teamSignalRevisions = teamSignals.mapValues { it.value.revision }
                if (change.full || change.teams.isNotEmpty()) refreshTeamUnread(change.full, change.teams)
                val rowSignals = snapshot.documents.associate { doc ->
                    val changes = (doc.get("changes") as? List<*>).orEmpty().mapNotNull { entry ->
                        val data = entry as? Map<*, *> ?: return@mapNotNull null
                        val key = data["key"] as? String ?: return@mapNotNull null
                        val revision = (data["revision"] as? Number)?.toLong() ?: return@mapNotNull null
                        if (InboxRef.fromKey(key, 1) == null) null else InboxRowSignal.Change(key, revision)
                    }
                    doc.id to InboxRowSignal(doc.getLong("revision") ?: 0, doc.getLong("historyFloor"), changes)
                }
                val revisions = rowSignals.mapValues { it.value.revision }
                if (lastServerShards != revisions) refreshActiveAssistant()
                lastServerShards = revisions
                renewSignalAuthority()
                receiveRowSignals(rowSignals)
            }
        }
        registrations += root.collection("inboxBadges").limit(16).addSnapshotListener(MetadataChanges.INCLUDE) { snapshot, error ->
            if (!valid(uid) || listenerEpoch != accountEpoch) return@addSnapshotListener
            if (error != null) {
                if (error.code in firestoreAuthorityErrors) invalidateCloud(uid)
                return@addSnapshotListener
            }
            if (snapshot?.metadata?.isFromCache == false) {
                badgeCount.value = snapshot.documents.sumOf {
                    (it.getLong("privateChatUnreadCount") ?: 0).coerceIn(0, 100)
                }.coerceAtMost(100).toInt()
                accountVerifiedAt = System.currentTimeMillis()
                renewSignalAuthority()
                scheduleLeaseExpiry()
            }
        }
    }

    private fun valid(uid: String): Boolean = owner == uid && auth.currentUser?.uid == uid

    private fun load(reset: Boolean, allowCache: Boolean, repair: Boolean = false) {
        val uid = owner ?: return
        val requestedQuery = cloudQuery
        val epoch = authorityEpoch
        val cursor = if (reset) null else next ?: return
        val requestedPages = if (repair) loadedPages.coerceAtLeast(1) else 1
        val currentRequest = ++listRequest
        val filterKey = if (requestedQuery.archivedOnly) "archived:" + requestedQuery.filter.wire else requestedQuery.filter.wire
        val cacheKey = JSONArray(listOf(filterKey, requestedQuery.category, requestedQuery.search, cursor?.json()?.toString())).toString()
        loadJob?.cancel()
        mutable.update { it.copy(loading = true) }
        loadJob = scope.launch {
            try {
                if (allowCache && cloudItems.isEmpty()) {
                    val cached = withContext(Dispatchers.IO) { store.cached(uid, cacheKey, System.currentTimeMillis()) }
                    if (cached != null && valid(uid) && epoch == authorityEpoch && requestedQuery == cloudQuery && listRequest == currentRequest) {
                        consumePage(cached.value, reset, offline = true, authorizedAt = cached.verifiedAt)
                    }
                }
                val command = JSONObject().put("action", "list")
                    .put("filter", if (requestedQuery.filter == InboxFilter.Archived) InboxFilter.All.wire else requestedQuery.filter.wire)
                if (requestedQuery.archived || requestedQuery.filter == InboxFilter.All) command.put("archived", requestedQuery.archived)
                requestedQuery.category?.let { command.put("category", it) }
                requestedQuery.search.takeIf(String::isNotEmpty)?.let { command.put("searchPrefix", it) }
                if (reset) command.put("includeSignals", true)
                cursor?.let { command.put("after", it.json()) }
                val firstPage = request(uid, command)
                if (!valid(uid) || requestedQuery != cloudQuery || epoch != authorityEpoch || listRequest != currentRequest) return@launch
                val authorizedAt = System.currentTimeMillis()
                val allRows = LinkedHashMap<String, JSONObject>()
                var page = firstPage
                var pagesRead = 1
                if (requestedPages > 1) {
                    command.remove("includeSignals")
                    while (true) {
                        val rows = page.getJSONArray("items")
                        for (index in 0 until rows.length()) {
                            val row = rows.getJSONObject(index)
                            allRows[row.getString("key")] = row
                        }
                        val after = page.optJSONObject("next") ?: break
                        if (pagesRead == requestedPages) break
                        command.put("after", after)
                        page = request(uid, command)
                        if (!valid(uid) || requestedQuery != cloudQuery || epoch != authorityEpoch || listRequest != currentRequest) return@launch
                        pagesRead++
                    }
                    page = JSONObject().put("items", JSONArray(allRows.values)).putOpt("next", page.optJSONObject("next"))
                }
                check(isCloudInboxLeaseFresh(authorizedAt, System.currentTimeMillis()))
                accountVerifiedAt = authorizedAt
                renewSignalAuthority()
                loadedPages = if (reset) pagesRead else loadedPages + pagesRead
                rowRetryAt = 0
                if (reset) firstPage.optJSONObject("signals")?.let { revisions ->
                    listVersions = revisions.keys().asSequence().associateWith(revisions::getLong)
                    listSignals?.let(::receiveRowSignals)
                }
                consumePage(page, reset, offline = false, authorizedAt = authorizedAt, limit = requestedPages * 50)
                cacheWrites.withLock {
                    if (valid(uid) && epoch == authorityEpoch)
                        withContext(Dispatchers.IO) { store.cache(uid, cacheKey, firstPage, authorizedAt) }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (valid(uid) && epoch == authorityEpoch && listRequest == currentRequest) {
                    if (repair) {
                        rowGap = true
                        rowRetryAt = System.currentTimeMillis() + 5000
                    }
                    pruneExpired()
                    cloudItems = cloudItems.map { it.copy(offline = true) }
                    mutable.update { it.copy(failed = true, cached = cloudItems.isNotEmpty(), loading = false) }
                    publishRows()
                    scheduleCloudRenewal()
                }
            } finally {
                if (valid(uid) && epoch == authorityEpoch && requestedQuery == cloudQuery && listRequest == currentRequest)
                    scheduleRowPatch()
            }
        }
    }

    private fun consumePage(page: JSONObject, reset: Boolean, offline: Boolean, authorizedAt: Long, limit: Int = 50) {
        if (!isCloudInboxLeaseFresh(authorizedAt, System.currentTimeMillis())) return
        val rows = page.getJSONArray("items").inboxItems().take(limit.coerceAtMost(10_000)).map { incoming ->
            verify(incoming.ref, authorizedAt)
            val row = incoming.mergeTeamSnapshot(projection.value[incoming.key])
            if (offline) row.copy(offline = true) else row
        }
        next = page.optJSONObject("next")?.let { InboxCursor(it.getLong("lastActivityAt"), it.getString("key"), it.nullableLong("pinOrder"), it.nullableString("titleSort")) }
        val pageRows = rows.associateBy { it.key }
        cloudItems = if (reset) rows else (cloudItems.associateBy { it.key } + pageRows).values.take(10_000)
        projection.update { previous ->
            val resetUnfiltered = reset && cloudQuery == InboxQuery(category = "messages")
            val retained = if (resetUnfiltered || previous.size > 10_000) previous.filterValues { it.ref in primedRefs } else previous
            retained + pageRows
        }
        mutable.update { it.copy(hasMore = next != null && cloudItems.size < 10_000, cached = offline, failed = false, loading = offline) }
        publishRows()
        scheduleLeaseExpiry()
        scheduleCloudRenewal()
    }

    private fun verify(ref: InboxRef, at: Long = System.currentTimeMillis()) {
        verifiedAt[ref] = maxOf(verifiedAt[ref] ?: 0, at)
    }

    private fun cloudFresh(ref: InboxRef, now: Long = System.currentTimeMillis()): Boolean =
        isCloudInboxLeaseFresh(verifiedAt[ref] ?: 0, now)

    private fun clearSignalAuthority() {
        if (signals.value != null) signalEpoch++
        signals.value = null
    }

    private fun renewSignalAuthority() {
        if (networkOnline && isCloudInboxLeaseFresh(accountVerifiedAt, System.currentTimeMillis())) {
            lastServerShards?.let {
                signals.value = InboxSignalRevisions(signalEpoch, it)
                if (teamBaselineExpired) {
                    teamBaselineExpired = false
                    refreshTeamUnread(true, emptySet())
                }
            }
        }
    }

    private fun pruneExpired() {
        val now = System.currentTimeMillis()
        if (verifiedAt.keys.removeAll { !cloudFresh(it, now) }) noticeAccess.value++
        cloudItems = cloudItems.filter { cloudFresh(it.ref, now) }
        projection.update { rows -> rows.filterValues { cloudFresh(it.ref, now) } }
        primedRefs.removeAll { !cloudFresh(it, now) }
        if (!isCloudInboxLeaseFresh(accountVerifiedAt, now)) {
            clearSignalAuthority()
            badgeCount.value = 0
            if (accountVerifiedAt > 0) teamBaselineExpired = true
            teamUnreadTotals.value = TeamUnreadTotals()
            accountVerifiedAt = 0
        }
    }

    private fun scheduleLeaseExpiry() {
        cloudLeaseJob?.cancel()
        val earliest = sequenceOf(verifiedAt.values.minOrNull(), accountVerifiedAt.takeIf { it > 0 }).filterNotNull().minOrNull() ?: return
        cloudLeaseJob = scope.launch {
            val now = System.currentTimeMillis()
            val wait = if (now < earliest) 0 else (earliest + CLOUD_INBOX_AUTHORIZATION_MS - now).coerceAtLeast(0)
            delay(wait)
            pruneExpired()
            publishRows()
            scheduleLeaseExpiry()
            if (_foreground.value && accountVerifiedAt == 0L) refreshSoon()
        }
    }

    private fun scheduleCloudRenewal() {
        cloudRenewalJob?.cancel()
        if (!_foreground.value || !networkOnline || owner == null || accountVerifiedAt <= 0) return
        val due = cloudInboxRenewalAt(accountVerifiedAt, cloudItems.asSequence().mapNotNull { verifiedAt[it.ref] }, lastCloudRenewalAttempt)
        cloudRenewalJob = scope.launch {
            delay((due - System.currentTimeMillis()).coerceAtLeast(0))
            lastCloudRenewalAttempt = System.currentTimeMillis()
            if (loadJob?.isActive != true) load(reset = true, allowCache = false, repair = loadedPages > 1)
            else scheduleCloudRenewal()
        }
    }

    private fun invalidateCloud(uid: String, ref: InboxRef? = null) = invalidateCloudRefs(uid, ref?.let(::setOf))

    fun invalidateTeamRows(uid: String, teamId: String, generation: Long, ids: Set<String>? = null) {
        if (!valid(uid) || ids?.isEmpty() == true) return
        val removed = verifiedAt.keys.filterTo(mutableSetOf()) {
            it.kind == "team" && it.sourceId == teamId && it.generation == generation && (ids == null || it.conversationId in ids)
        }
        notifications.invalidate { ref -> ref?.kind == "team" && ref.sourceId == teamId && ref.generation == generation &&
            (ids == null || ref.conversationId in ids) }
        teamUnreadTotals.update { it.invalidate(setOf(teamId)) }
        invalidateCloudRefs(uid, removed, notify = false)
        if (ids != null) refreshTeamUnread(false, setOf(teamId))
    }

    private fun invalidateCloudRefs(uid: String, removed: Set<InboxRef>?, notify: Boolean = true) {
        if (!valid(uid)) return
        authorityEpoch++
        noticeAccess.value++
        resetRowSync()
        if (removed == null) listSignals = null
        if (notify) notifications.invalidate(if (removed == null) null else { ref -> ref in removed })
        if (removed == null) {
            teamSignalRevisions = null
            verifiedAt.clear()
            lastServerShards = null
            clearSignalAuthority()
            cloudItems = emptyList()
            next = null
            projection.value = emptyMap()
            primedRefs.clear()
            badgeCount.value = 0
            teamUnreadTotals.value = TeamUnreadTotals()
            accountVerifiedAt = 0
            dmReceiptsRevision = null
            mutable.update { it.copy(loading = false, hasMore = false, cached = false, failed = true, dmReceipts = false) }
        } else {
            val teams = removed.filter { it.kind == "team" }.mapTo(mutableSetOf()) { it.sourceId }
            if (notify && teams.isNotEmpty()) {
                teamUnreadTotals.update { it.invalidate(teams) }
                refreshTeamUnread(false, teams)
            }
            verifiedAt.keys.removeAll(removed)
            cloudItems = cloudItems.filterNot { it.ref in removed }
            projection.update { rows -> rows.filterValues { it.ref !in removed } }
            primedRefs.removeAll(removed)
            mutable.update { it.copy(loading = false) }
        }
        val shown = _alert.value
        if (shown != null && (removed == null || shown.alert.ref in removed)) dismissAlert(shown)
        publishRows()
        scheduleLeaseExpiry()
        scope.launch {
            try {
                cacheWrites.withLock { withContext(Dispatchers.IO) { store.purgePages(uid) } }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                if (valid(uid)) mutable.update { it.copy(writeError = "storage") }
            }
        }
    }

    private fun publishRows() {
        val local = (otherAssistant.value + localAssistant.value.map { row ->
            row.copy(conversationSummarySync = conversationChoices[row.key]?.consent?.enabled ?: true)
        }).associateBy { it.key }
        val rows = local.toMutableMap()
        val cloudRows = cloudItems.associateBy { it.key } +
            projection.value.filterValues { it.ref.kind == "assistant" }
        for (remote in cloudRows.values) {
            if (!cloudFresh(remote.ref)) continue
            val source = local[remote.key]
            if (source == null || remote.ref.kind != "assistant") {
                rows[remote.key] = if (remote.ref.kind == "assistant") remote.copy(offline = true) else remote
                continue
            }
            rows[remote.key] = if (source.localOnly && source.conversationSummarySync != null &&
                (!remoteEnabled || !source.conversationSummarySync)) {
                source
            } else remote.copy(
                conversationSummarySync = source.conversationSummarySync,
                title = source.title.ifBlank { remote.title },
                context = source.context.ifBlank { remote.context },
                baselineCursor = source.baselineCursor,
                offline = source.offline,
            )
        }
        val grouped = pending.value.entries.groupBy { it.ref.key }
        val base = projection.value
        displayedProjection.value = if (grouped.isEmpty()) base else base.toMutableMap().apply {
            for ((key, operations) in grouped) {
                val row = base[key] ?: continue
                put(key, operations.fold(row) { item, op -> op.apply(item) })
            }
        }
        val merged = rows.values.map { item -> grouped[item.key].orEmpty().fold(item) { row, op -> op.apply(row) } }
        mutable.update { it.copy(rows = merged.sortedWith(InboxItem.ordering)) }
    }

    fun mutate(operation: InboxOperation, item: InboxItem? = null, automatic: Boolean = false) {
        if (!operation.ref.isValid()) return
        val account = owner
        val epoch = accountEpoch
        val deviceOwner = localOwner
        scope.launch {
            try {
                if (item?.localOnly == true) {
                    outboxLock.withLock {
                        if (deviceOwner != localOwner) return@withLock
                        val changed = withContext(Dispatchers.IO) { store.rememberLocal(deviceOwner, item, operation) }
                        if (deviceOwner == localOwner) {
                            localAssistant.update { entries -> entries.map { if (it.ref == changed.ref) it.withLocalState(changed) else it } }
                            otherAssistant.update { entries -> entries.map { if (it.ref == changed.ref) it.withLocalState(changed) else it } }
                            if (operation.action == "markRead") AssistantInboxAlerts.cancelRead(operation.ref, operation.body.getLong("through"), operation.body.nullableLong("observedPendingActionRevision"),
                                operation.body.nullableLong("observedFailureRevision"))
                        }
                    }
                    if (operation.action == "markRead") {
                        if (activeRef?.key == item.key) refreshActiveAssistant()
                        if (assistantCloudAllowed(item.key) && assistantSources[item.key]?.route?.hostId == null) publishAssistant()
                    }
                    return@launch
                }
                if (account == null || !valid(account)) return@launch
                val observed = projection.value[operation.ref.key]?.takeIf { it.ref == operation.ref }?.preferencesRevision ?: 0L
                val queued = outboxLock.withLock {
                    if (!valid(account) || epoch != accountEpoch) return@withLock false
                    val previous = pending.value
                    val queued = withContext(Dispatchers.IO) { store.enqueue(account, operation, observed, previous) }
                    if (!valid(account) || epoch != accountEpoch || queued == null) return@withLock false
                    pending.value = queued
                    true
                }
                if (!valid(account) || epoch != accountEpoch) return@launch
                if (!queued) {
                    mutable.update { it.copy(writeError = "capacity") }
                    return@launch
                }
                if (operation.action == "markRead") {
                    AssistantInboxAlerts.cancelRead(operation.ref, operation.body.getLong("through"), operation.body.nullableLong("observedPendingActionRevision"),
                                operation.body.nullableLong("observedFailureRevision"))
                    if (automatic) pendingReadKeys += operation.ref.key
                }
                mutable.update { it.copy(writeError = null) }
                scheduleDrain(if (automatic && activeRef?.key == operation.ref.key) 1_000 else 0)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                mutable.update { it.copy(writeError = "storage") }
            }
        }
    }

    fun flushRead(key: String) {
        if (pendingReadKeys.remove(key)) scheduleDrain(0)
    }

    fun movePin(row: InboxItem, direction: Int) {
        if (cloudQuery.category != "messages") return
        val listed = cloudQuery.listed(state.value.rows)
        val pinned = listed.subList(0, cloudQuery.pinnedCount(listed))
        val from = pinned.indexOfFirst { it.ref == row.ref }
        if (from < 0) return
        val to = from + direction
        val sibling = pinned.getOrNull(to) ?: return
        val siblingRank = sibling.pinOrder ?: return
        val rowRank = row.pinOrder ?: return
        val left = if (direction < 0) pinned.getOrNull(to - 1)?.pinOrder ?: 0 else siblingRank
        val right = if (direction < 0) siblingRank else pinned.getOrNull(to + 1)?.pinOrder ?: 9_007_199_254_740_991L
        if (right - left > 1) {
            val rank = if (to == pinned.lastIndex) minOf(right - 1, left + 1_000) else left + (right - left) / 2
            mutate(InboxOperation.preferences(row, JSONObject().put("pinOrder", rank)), row)
        } else {
            mutate(InboxOperation.preferences(sibling, JSONObject().put("pinOrder", rowRank)), sibling)
            mutate(InboxOperation.preferences(row, JSONObject().put("pinOrder", siblingRank)), row)
        }
    }

    fun markAllRead() {
        val uid = owner ?: return
        if (!networkOnline || !state.value.readBatchReady || state.value.readBatchBusy || !valid(uid)) return
        val requestedAt = System.currentTimeMillis()
        val jobId = java.util.UUID.randomUUID().toString()
        mutable.update { it.copy(readBatchBusy = true, writeError = null) }
        readBatchJob = scope.launch {
            try {
                withContext(Dispatchers.IO) { store.setValue(uid, "readBatch", jobId) }
                if (!valid(uid)) return@launch
                if (!networkOnline) {
                    finishReadBatch(uid, "network")
                    return@launch
                }
                val completed = try {
                    val reply = request(uid, JSONObject().put("action", "markAllReadSnapshot")
                        .put("operationId", jobId).put("requestedAt", requestedAt).put("category", "messages"))
                    completeBatchIfTerminal(uid, jobId, reply)
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (failure: TeamMessageFailure) {
                    if (failure.status in setOf(400, 401, 403, 409)) {
                        finishReadBatch(uid, "network")
                        true
                    } else false
                }
                catch (_: Exception) { false }
                if (!completed) pollReadBatch(uid, jobId)
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                if (valid(uid)) mutable.update { it.copy(readBatchBusy = false, writeError = "storage") }
            }
        }
    }

    private suspend fun restoreReadBatch(uid: String) {
        try {
            val jobId = withContext(Dispatchers.IO) { store.value(uid, "readBatch") }
            if (!valid(uid)) return
            mutable.update { it.copy(readBatchReady = true, readBatchBusy = jobId != null) }
            if (jobId != null) readBatchJob = scope.launch { pollReadBatch(uid, jobId) }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) {
            if (valid(uid)) mutable.update { it.copy(writeError = "storage") }
        }
    }

    private suspend fun pollReadBatch(uid: String, jobId: String) {
        // Recovery checks status only. A missing operation needs another explicit user action.
        while (valid(uid)) {
            delay(1_500)
            if (!networkOnline || !_foreground.value) continue
            try {
                val reply = request(uid, JSONObject().put("action", "readBatchStatus").put("jobId", jobId))
                if (completeBatchIfTerminal(uid, jobId, reply)) return
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: TeamMessageFailure) {
                if (failure.status in setOf(401, 403, 404, 410)) {
                    finishReadBatch(uid, "batchMissing")
                    return
                }
            } catch (_: Exception) { }
        }
    }

    private suspend fun completeBatchIfTerminal(uid: String, jobId: String, reply: JSONObject): Boolean {
        if (reply.optString("jobId") != jobId) return false
        val state = reply.optString("state")
        if (state == "complete" || state == "expired") {
            finishReadBatch(uid, "batchMissing".takeIf { state == "expired" })
            return true
        }
        return false
    }

    private suspend fun finishReadBatch(uid: String, error: String?) {
        withContext(Dispatchers.IO) { store.setValue(uid, "readBatch", null) }
        if (valid(uid)) {
            mutable.update { it.copy(readBatchBusy = false, writeError = error) }
            refreshSoon()
        }
    }

    fun clearRejected() {
        val uid = owner ?: return
        val epoch = accountEpoch
        scope.launch {
            outboxLock.withLock {
                if (!valid(uid) || epoch != accountEpoch) return@withLock
                withContext(Dispatchers.IO) { store.clearRejected(uid) }
                if (valid(uid) && epoch == accountEpoch) mutable.update {
                    it.copy(rejected = false, writeError = it.writeError.takeUnless { code -> code == "preferenceConflict" })
                }
            }
        }
    }

    private fun scheduleDrain(wait: Long) {
        val uid = owner ?: return
        if (drainTimer?.isActive == true && wait > 0L) return
        drainTimer?.cancel()
        drainTimer = scope.launch {
            delay(wait)
            startDrain(uid)
        }
    }

    private fun startDrain(uid: String) {
        if (drainJob?.isActive == true || !valid(uid)) return
        drainJob = scope.launch {
            val batcher = InboxWriteBatcher()
            val epoch = accountEpoch
            while (valid(uid) && epoch == accountEpoch) {
                val batch = batcher.next(pending.value.entries)
                if (batch.isEmpty()) break
                try {
                    sendOperations(uid, batch)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    val serverFailure = failure as? TeamMessageFailure
                    if (serverFailure != null && (serverFailure.code in terminalErrors || serverFailure.status in setOf(401, 403))) {
                        if (batcher.splitRejected(batch.size, serverFailure)) continue
                        if (batch.size > 1 && serverFailure.status !in setOf(401, 403)) {
                            delay(5_000)
                            continue
                        }
                        settle(uid, epoch, batch.map { InboxWriteResult(it, serverFailure.code) }, emptyMap())
                    } else {
                        delay(5_000)
                        continue
                    }
                }
                if (epoch != accountEpoch || !valid(uid)) break
                batcher.completed()
                refreshSoon()
            }
        }
    }

    private suspend fun sendOperations(uid: String, batch: List<InboxOperation>) {
        val epoch = accountEpoch
        val before = projection.value
        // An aggregate can observe a write while its HTTP response is still in flight.
        writingTeams = batch.mapNotNullTo(mutableSetOf()) { operation ->
            val ref = operation.ref
            val row = before[ref.key]?.takeIf { it.ref == ref }
            ref.sourceId.takeIf { ref.kind == "team" && (row == null || row.category == "team") }
        }
        try {
            val outcomes = if (batch.size == 1) {
                val operation = batch.single()
                val response = request(uid, operation.body).optJSONObject("item")?.let(InboxItem::parse)
                listOf(InboxWriteResult(operation, response = response))
            } else {
                val reads = JSONArray(batch.map { JSONObject(it.body.toString()).apply { remove("action") } })
                val results = request(uid, JSONObject().put("action", "markAllRead").put("entries", reads)).getJSONArray("results")
                val byKey = (0 until results.length()).associate { results.getJSONObject(it).let { item -> item.getString("key") to item } }
                batch.map { operation ->
                    val answer = byKey.getValue(operation.ref.key)
                    InboxWriteResult(operation, if (answer.optBoolean("ok")) null else answer.optString("code"))
                }
            }
            settle(uid, epoch, outcomes, before)
        } finally {
            if (epoch == accountEpoch) writingTeams = emptySet()
        }
    }

    private suspend fun settle(
        uid: String, epoch: Long, outcomes: List<InboxWriteResult>, before: Map<String, InboxItem>,
    ) = outboxLock.withLock {
        if (!valid(uid) || epoch != accountEpoch) return@withLock
        // A read may have been superseded while the HTTP request was in flight. Only the
        // admissions actually settled by SQLite may disappear from the current snapshot.
        val previous = pending.value
        val remaining = withContext(Dispatchers.IO) { store.settle(uid, outcomes, previous) }
        if (!valid(uid) || epoch != accountEpoch) return@withLock
        for ((operation, rejection, response) in outcomes) {
            if (rejection == null) acknowledge(uid, operation, response, before[operation.ref.key])
            else reject(uid, operation, rejection)
        }
        if (remaining === previous) publishRows() else pending.value = remaining
    }

    private fun acknowledge(uid: String, operation: InboxOperation, response: InboxItem?, before: InboxItem?) {
        if (!valid(uid)) return
        val ref = operation.ref
        val current = projection.value[ref.key]
        val after = response?.takeIf { it.ref == ref }?.mergeTeamSnapshot(current) ?: current?.let(operation::apply)
        val totals = teamUnreadTotals.value
        val updated = totals.acknowledge(ref, before?.takeIf { it.ref == ref }, after?.takeIf { it.ref == ref })
        if (updated !== totals) {
            teamUnreadTotals.value = updated
            refreshTeamUnread(false, setOf(ref.sourceId))
        }
        if (response != null && response.ref == ref && after != null) {
            verify(response.ref)
            val row = after
            if (row.ref == response.ref) primedRefs.add(row.ref)
            projection.update { it + (row.key to row) }
            cloudItems = cloudItems.map { if (it.key == row.key) row else it }
            scheduleLeaseExpiry()
        } else if (response == null) {
            projection.update { rows ->
                val row = rows[operation.ref.key] ?: return@update rows
                rows + (row.key to operation.apply(row))
            }
            cloudItems = cloudItems.map(operation::apply)
        }
    }

    private fun reject(uid: String, operation: InboxOperation, reason: String) {
        if (reason in sourceAuthorityErrors) invalidateCloud(uid, operation.ref)
        if (valid(uid)) mutable.update {
            val conflict = reason == "PREFERENCE_REVISION_CONFLICT" || operation.action == "preferences" && reason == "OPERATION_CONFLICT"
            it.copy(rejected = true, writeError = if (conflict) "preferenceConflict" else it.writeError)
        }
    }

    private fun resetRowSync() {
        rowPatchJob?.cancel()
        rowPatchJob = null
        changedRowKeys.clear()
        listVersions = null
        rowGap = false
        rowRetryAt = 0
        loadedPages = 0
    }

    private fun receiveRowSignals(snapshot: Map<String, InboxRowSignal>) {
        listSignals = snapshot
        val versions = listVersions?.toMutableMap() ?: run {
            if (!state.value.loading) refreshSoon()
            return
        }
        for ((id, change) in snapshot) {
            val previous = versions[id] ?: 0
            if (change.revision <= previous) continue
            if (change.historyFloor == null || previous < change.historyFloor ||
                change.changes.lastOrNull()?.revision != change.revision) {
                rowGap = true
                break
            }
            versions[id] = change.revision
            change.changes.filter { it.revision > previous && !it.key.startsWith("assistant:") }
                .forEach { changedRowKeys.add(it.key) }
        }
        listVersions = versions
        if (changedRowKeys.size > 200) rowGap = true
        scheduleRowPatch()
    }

    private fun scheduleRowPatch() {
        val uid = owner ?: return
        if (state.value.loading || rowPatchJob?.isActive == true || (!rowGap && changedRowKeys.isEmpty()) ||
            (!networkOnline && rowRetryAt != 0L)) return
        val query = cloudQuery
        val epoch = authorityEpoch
        rowPatchJob = scope.launch {
            var keys = emptySet<String>()
            try {
                delay(maxOf(25, rowRetryAt - System.currentTimeMillis()))
                if (!valid(uid) || authorityEpoch != epoch || cloudQuery != query || state.value.loading) return@launch
                if (rowGap || query.search.isNotEmpty()) {
                    rowGap = false
                    changedRowKeys.clear()
                    load(reset = true, allowCache = false, repair = true)
                    return@launch
                }
                val requestVersion = listRequest
                keys = changedRowKeys.take(50).toSet()
                changedRowKeys.removeAll(keys)
                if (keys.isEmpty()) return@launch
                val response = request(uid, JSONObject().put("action", "inboxItems").put("keys", JSONArray(keys.toList())))
                if (!valid(uid) || authorityEpoch != epoch || cloudQuery != query) return@launch
                if (rowGap || state.value.loading || listRequest != requestVersion) {
                    if (!rowGap) changedRowKeys.addAll(keys)
                    return@launch
                }
                val accepted = keys - changedRowKeys
                val confirmed = response.getJSONArray("items").inboxItems().filter { it.key in accepted }
                rowRetryAt = 0
                applyRowPatch(uid, accepted, confirmed, query)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (valid(uid) && authorityEpoch == epoch && cloudQuery == query) {
                    changedRowKeys.addAll(keys)
                    rowRetryAt = System.currentTimeMillis() + 5000
                    mutable.update { it.copy(failed = true) }
                }
            } finally {
                if (valid(uid) && cloudQuery == query && rowPatchJob == currentCoroutineContext()[Job]) {
                    rowPatchJob = null
                    scheduleRowPatch()
                }
            }
        }
    }

    private suspend fun applyRowPatch(uid: String, keys: Set<String>, confirmed: List<InboxItem>, query: InboxQuery) {
        if (keys.isEmpty()) return
        val missing = keys - confirmed.map { it.key }.toSet()
        val now = System.currentTimeMillis()
        val previous = projection.value
        val merged = confirmed.map { row ->
            verify(row.ref, now)
            row.mergeTeamSnapshot(previous[row.key])
        }
        verifiedAt.keys.removeAll { it.key in missing }
        primedRefs.removeAll { it.key in missing }
        projection.update { rows ->
            val retained = rows.filterKeys { it !in keys }
            if (retained.size + merged.size > 10_000) retained.filterValues { it.ref in primedRefs } + merged.associateBy { it.key }
            else retained + merged.associateBy { it.key }
        }
        val boundary = next
        val patch = merged.filter { row -> row.matches(query) && (boundary == null || row.within(boundary)) }
        val window = (cloudItems.filterNot { it.key in keys } + patch).sortedWith(InboxItem.ordering)
        val capacity = (loadedPages.coerceAtLeast(1) * 50).coerceAtMost(10_000)
        cloudItems = window.take(capacity)
        if (window.size > capacity) {
            val tail = cloudItems.last()
            next = InboxCursor(tail.lastActivityAt, tail.key, tail.pinOrder)
        }
        mutable.update { it.copy(hasMore = next != null && cloudItems.size < 10_000, failed = false, cached = false) }
        publishRows()
        scheduleLeaseExpiry()
        scheduleCloudRenewal()
        if (missing.isNotEmpty()) {
            authorityEpoch++
            noticeAccess.value++
            notifications.invalidate { ref -> ref?.key in missing }
            cacheWrites.withLock { withContext(Dispatchers.IO) { store.purgePages(uid) } }
        }
    }

    private fun InboxItem.within(boundary: InboxCursor): Boolean {
        val rank = pinOrder ?: Long.MAX_VALUE
        val boundaryRank = boundary.pinOrder ?: Long.MAX_VALUE
        if (rank != boundaryRank) return rank < boundaryRank
        if (lastActivityAt != boundary.lastActivityAt) return lastActivityAt > boundary.lastActivityAt
        return key <= boundary.key
    }

    private fun refreshSoon() {
        refreshActiveAssistant()
        if (refreshJob?.isActive == true) return
        refreshJob = scope.launch {
            delay(250)
            if (loadJob?.isActive != true) load(reset = true, allowCache = false, repair = loadedPages > 1)
        }
    }

    private fun refreshTeamUnread(full: Boolean, teams: Set<String>) {
        val uid = owner ?: return
        teamFullRefresh = teamFullRefresh || full || !teamUnreadTotals.value.hasBaseline
        dirtyTeams.addAll(teams)
        if (teamUnreadRefresh?.isActive == true) return
        teamUnreadRefresh = scope.launch {
            while ((teamFullRefresh || dirtyTeams.isNotEmpty()) && valid(uid)) {
                delay(250)
                val all = teamFullRefresh
                val batch = dirtyTeams.asSequence().filterNot { it in writingTeams }.take(30).toSet()
                if (!all && batch.isEmpty()) continue
                teamFullRefresh = false
                if (all) dirtyTeams.clear() else dirtyTeams.removeAll(batch)
                try {
                    val command = JSONObject().put("action", "teamUnread")
                    if (!all) command.put("teamIds", JSONArray(batch))
                    val since = teamUnreadTotals.value.revision
                    val counts = request(uid, command).getJSONObject("byTeam")
                    if (!valid(uid)) return@launch
                    val updates = counts.keys().asSequence().associateWith { key ->
                        val total = counts.getJSONObject(key)
                        TeamUnreadCounts(total.getInt("count"), total.getInt("manualCount"))
                    }
                    val refreshed = teamUnreadTotals.value.refresh(updates, batch.takeUnless { all }, since, writingTeams)
                    teamUnreadTotals.value = refreshed.totals
                    dirtyTeams.addAll(refreshed.deferred)
                } catch (cancelled: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    if (!valid(uid) || teamSignalRevisions == null) return@launch
                    teamFullRefresh = teamFullRefresh || all
                    dirtyTeams.addAll(batch)
                } catch (_: Exception) {
                    if (!valid(uid) || teamSignalRevisions == null) return@launch
                    teamFullRefresh = teamFullRefresh || all
                    dirtyTeams.addAll(batch)
                    delay(5_000)
                }
            }
        }
    }

    private fun applyReceipts(uid: String, prefs: JSONObject) {
        if (!valid(uid)) return
        dmReceiptsRevision = prefs.nullableLong("dmReceiptsRevision")
        mutable.update { it.copy(dmReceipts = prefs.optBoolean("dmReceipts"), writeError = null) }
    }

    private suspend fun refreshReceipts(uid: String) {
        try { applyReceipts(uid, request(uid, JSONObject().put("action", "accountPreferences"))) }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { }
    }

    fun setReceipts(enabled: Boolean) {
        val uid = owner ?: return
        scope.launch {
            receiptWrites.withLock {
                if (!valid(uid)) return@withLock
                val revision = dmReceiptsRevision
                try {
                    val command = JSONObject().put("action", "accountPreferences").put("dmReceipts", enabled)
                    revision?.let { command.put("expectedDMReceiptsRevision", it) }
                    applyReceipts(uid, request(uid, command))
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (failure: Exception) {
                    val conflict = failure is TeamMessageFailure && failure.code.startsWith("DM_RECEIPTS_REVISION_")
                    if (conflict) refreshReceipts(uid)
                    if (valid(uid)) mutable.update { it.copy(writeError = if (conflict) "preferenceConflict" else "network") }
                }
            }
        }
    }

    suspend fun peerReceipt(ref: InboxRef): Long? {
        val uid = owner ?: return null
        if (!state.value.dmReceipts) return null
        return request(uid, JSONObject().put("action", "peerReceipt").put("key", ref.key).put("generation", ref.generation))
            .let { if (valid(uid) && !it.isNull("readThrough")) it.optLong("readThrough") else null }
    }

    fun setAssistantSync(enabled: Boolean) = changeAssistantConsent { uid ->
        val saved = withContext(Dispatchers.IO) { store.changeConsent(uid, enabled) }
        if (!valid(uid)) return@changeAssistantConsent
        assistantConsent = saved
        if (!saved.enabled) {
            val localKeys = assistantSources.values.filter { it.route.local != null }.mapTo(mutableSetOf()) { it.item.key }
            invalidateCloudRefs(uid, verifiedAt.keys.filterTo(mutableSetOf()) { it.key in localKeys && it.kind == "assistant" })
            notifications.invalidate { it?.kind == "assistant" && it.key in localKeys }
        }
        mutable.update { it.copy(syncAssistant = saved.enabled, writeError = null) }
    }

    fun setConversationSummarySync(row: InboxItem, enabled: Boolean) {
        val entry = assistantSources[row.key]?.takeIf { it.route.hostId == null } ?: return
        changeAssistantConsent { uid ->
            val choice = withContext(Dispatchers.IO) {
                store.changeConversationConsent(uid, entry.item.ref, entry.item.sourceRevision, enabled)
            }
            if (valid(uid)) {
                conversationChoices = conversationChoices + (row.key to choice)
                if (!enabled && row.ref.generation > 0) invalidateCloud(uid, row.ref)
            }
        }
    }

    private fun changeAssistantConsent(change: suspend (String) -> Unit) {
        val uid = owner ?: return
        scope.launch {
            consentWrites.withLock {
                if (!valid(uid) || !consentReady) return@withLock
                changingConsent = true
                try {
                    syncJob?.let { it.cancel(); it.join() }
                    syncJob = null
                    if (!valid(uid)) return@withLock
                    change(uid)
                    assistantSources.values.filter { it.route.local != null }.forEach(::reconcileAssistantActions)
                    publishRows()
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) {
                    if (valid(uid)) mutable.update { it.copy(writeError = "storage") }
                } finally {
                    changingConsent = false
                    publishAssistant()
                }
            }
        }
    }

    fun assistantCatalog(local: List<AssistantCatalogEntry>, remoteUid: String?, remote: List<AssistantCatalogEntry>) {
        val previousLocal = assistantSources.values.filter { it.route.hostId == null }.associateBy { it.route.sessionId }
        val entries = local.map { current ->
            val previous = previousLocal[current.route.sessionId]
            if (current.publishable || previous == null || !previous.publishable) current
            else previous.copy(route = current.route, item = previous.item.copy(title = current.item.title, context = current.item.context))
        } + remote.takeIf { remoteUid != null && remoteUid == owner }.orEmpty()
        val next = entries.sortedByDescending { it.route.hostId != null }.associateBy { it.item.key }
        for (entry in entries) {
            if (entry.route.local == null) continue
            val item = entry.item
            val previous = assistantSources[item.key]?.item
            reconcileAssistantActions(entry)
            val cloudEnabled = remoteEnabled && conversationChoices[item.key]?.consent?.enabled != false
            if (!entry.publishable || cloudEnabled || owner != null && !consentReady ||
                item.sourceRevision <= (previous?.sourceRevision ?: -1)) continue
            val newFailure = item.state == "failed" && (item.failureRevision ?: 0) > (previous?.failureRevision ?: 0)
            val kind = when {
                newFailure -> "failure"
                previous == null || item.sourceCursor <= previous.sourceCursor -> continue
                item.pendingActionCount > 0 -> continue
                item.attentionKind == "failure" -> "failure"
                else -> "completion"
            }
            val eventTime = if (newFailure) item.failureAt ?: 0 else item.lastActivityAt
            val id = if (newFailure) localAssistantFailureId(item) else localAssistantResultId(item, kind)
            addAssistantNotice(item, id, kind, eventTime)
        }
        if (next == assistantSources) return
        assistantSources.clear()
        assistantSources.putAll(next)
        noticeAccess.value++
        refreshAssistantLocal()
        publishAssistant()
    }

    private fun reconcileAssistantActions(entry: AssistantCatalogEntry) {
        val item = entry.item
        val actions = entry.actions ?: return
        val identities = actions.associateBy { localAssistantNoticeId(item.key, it.key, it.kind) }
        notifications.reconcileLocalActions(item.key, identities.keys)
        AssistantInboxAlerts.cancelPending(item.ref, identities.keys)
        if (owner != null && !consentReady || remoteEnabled && conversationChoices[item.key]?.consent?.enabled != false) return
        for ((id, action) in identities) addAssistantNotice(item, id, action.kind, item.pendingActionAt ?: 0)
    }

    private fun addAssistantNotice(item: InboxItem, id: String, kind: String, eventTime: Long, delayMs: Long? = null) {
        if (eventTime < notifications.startedAt) return
        val action = kind == "input" || kind == "approval"
        notifications.addLocal(NotificationEntry(id, item.key, item.ref.generation, item.sourceCursor, kind, item.title,
            "Assistant", eventTime, false, null, null, null, "pending".takeIf { action }))
        val personal = localAssistant.value.firstOrNull { it.key == item.key }
        if (personal?.archived == true || personal?.notificationMode == "none") return
        AssistantInboxAlerts.local(context, localOwner, InboxAlert(item.ref, id,
            kind, item.sourceCursor, item.title, "", eventTime + 3_600_000,
            deliverAfter = eventTime + (delayMs ?: if (action) 6_000 else if (kind == "completion") 5_000 else 0),
            failureRevision = item.failureRevision.takeIf { kind == "failure" }))
    }

    fun captureBackgroundAssistant(session: String, spec: com.lingxi.code.conversation.ConversationRecoverySpec, kind: String, delayMs: Long?) {
        val capturedOwner = localOwner
        scope.launch {
            val entry = withContext(Dispatchers.IO) {
                val home = java.io.File(com.lingxi.code.project.MobileUserStorage.directories(context).configHome)
                val json = LocalAssistantActivity.summary(home, session)
                val activity = AssistantActivity.parse(json) ?: return@withContext null
                val route = InboxAssistantRoute(local = com.lingxi.code.conversation.ConversationLaunchRequest(
                    session, null, spec.workspaceKey, spec.sessionMode, transcriptPath = spec.transcriptPath), sessionId = session)
                assistantEntry(route, "", "", localSourceId, activity.at, json, false)
                    ?.copy(actions = LocalAssistantActivity.actions(home, session, activity))
            } ?: return@launch
            if (!isNotificationOwner(capturedOwner)) return@launch
            val item = entry.item
            entry.actions?.let { actions ->
                val ids = actions.mapTo(mutableSetOf()) { localAssistantNoticeId(item.key, it.key, it.kind) }
                notifications.reconcileLocalActions(item.key, ids)
                AssistantInboxAlerts.cancelPending(item.ref, ids)
            }
            if (owner != null && !consentReady) {
                val authorized = withContext(Dispatchers.IO) { store.consent(capturedOwner) to store.conversationConsents(capturedOwner) }
                if (!isNotificationOwner(capturedOwner) ||
                    authorized.first.enabled && authorized.second[item.key]?.consent?.enabled != false) return@launch
            } else if (remoteEnabled && conversationChoices[item.key]?.consent?.enabled != false) return@launch
            if (kind == "input" || kind == "approval") {
                for (action in entry.actions.orEmpty()) {
                    if (action.kind == kind) addAssistantNotice(item, localAssistantNoticeId(item.key, action.key, kind),
                        kind, item.pendingActionAt ?: 0, delayMs)
                }
            } else {
                if (kind == "failure" && item.state != "failed" || kind == "completion" && item.sourceCursor == 0L) return@launch
                val id = if (kind == "failure") localAssistantFailureId(item) else localAssistantResultId(item, kind)
                addAssistantNotice(item, id, kind,
                    if (kind == "failure") item.failureAt ?: 0 else item.lastActivityAt, delayMs)
            }
        }
    }

    private fun refreshAssistantLocal() {
        val uid = localOwner
        val sources = assistantSources.values.toList()
        scope.launch {
            val hydrated = withContext(Dispatchers.IO) {
                sources.map { entry ->
                    val previous = store.value(uid, "local:${entry.item.key}")?.let { InboxItem.parse(JSONObject(it)) }
                    entry.item.withLocalState(previous) to entry.route.hostId
                }.partition { it.second == null }
            }
            if (localOwner != uid || sources != assistantSources.values.toList()) return@launch
            localAssistant.value = hydrated.first.map { it.first }
            otherAssistant.value = hydrated.second.map { it.first }
        }
    }

    private fun publishAssistant() {
        val uid = owner ?: return
        syncRequested = true
        if (!consentReady || changingConsent || syncJob?.isActive == true) return
        syncJob = scope.launch {
            delay(250)
            while (syncRequested && valid(uid)) {
                syncRequested = false
                val entries = assistantSources.values.filter { it.publishable && it.route.hostId == null }
                try {
                    val (changed, _) = assistantPublisher.sync(uid, assistantConsent, entries)
                    if (valid(uid)) {
                        if (changed) refreshSoon()
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    if (!valid(uid)) break
                    delay(5_000)
                    syncRequested = true
                }
            }
        }
    }

    private fun assistantCloudAllowed(key: String): Boolean {
        val entry = assistantSources[key] ?: return false
        return entry.route.hostId != null || (consentReady && remoteEnabled && conversationChoices[key]?.consent?.enabled != false)
    }

    private fun refreshActiveAssistant() {
        val uid = owner ?: return
        val ref = activeRef?.takeIf { it.kind == "assistant" && assistantCloudAllowed(it.key) } ?: return
        activeAssistantLookup?.cancel()
        activeAssistantLookup = scope.launch {
            delay(150)
            try {
                val body = JSONObject().put("action", "get").put("key", ref.key)
                val cloud = request(uid, body).optJSONObject("item")?.let(InboxItem::parse)
                    ?.takeIf { it.key == ref.key && it.ref.generation > 0 } ?: return@launch
                if (!valid(uid) || activeRef?.key != ref.key || !assistantCloudAllowed(ref.key)) return@launch
                val local = localAssistant.value.firstOrNull { it.key == ref.key }
                    ?: otherAssistant.value.firstOrNull { it.key == ref.key }
                verify(cloud.ref)
                primedRefs.add(cloud.ref)
                val confirmed = cloud.mergeTeamSnapshot(projection.value[cloud.key])
                projection.update { it + (confirmed.key to confirmed) }
                publishRows()
                scheduleLeaseExpiry()
                // Reconcile a locally observed cursor from before this summary was reachable.
                // An independent reminder on another device must survive that reconciliation.
                val through = minOf(local?.readThrough ?: 0, cloud.sourceCursor)
                if (through > cloud.readThrough && pending.value.entries.none {
                    it.ref == cloud.ref && it.action == "markRead" && it.body.optLong("through") >= through
                }) {
                    mutate(InboxOperation.read(cloud.ref, through, cloud.manualUnreadRevision, preserveManualUnread = true), automatic = true)
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: TeamMessageFailure) {
                val cached = projection.value[ref.key]?.ref
                if (valid(uid) && cached?.kind == "assistant" &&
                    (failure.status == 403 || failure.code in sourceAuthorityErrors)) invalidateCloud(uid, cached)
            } catch (_: Exception) { }
        }
    }

    fun assistantRoute(key: String): InboxAssistantRoute? = assistantSources[key]?.route

    fun remoteAssistant(hostId: String, sessionId: String): InboxItem? {
        val id = sessionId
        val key = assistantSources.values.firstOrNull { it.route.hostId == hostId && it.item.ref.conversationId == id }?.item?.key
        return state.value.rows.firstOrNull { item ->
            item.ref.kind == "assistant" && item.ref.conversationId == id &&
                (item.key == key || item.remoteHostId == hostId)
        }
    }

    fun friendUnread(ref: InboxRef, count: Int, manual: Boolean, head: Long, through: Long): ConversationUnread {
        val confirmed = projection.value[ref.key]?.takeIf { it.ref == ref && cloudFresh(ref) }
            ?: return ConversationUnread(count, manual)
        val base = confirmed.copy(sourceCursor = head, readThrough = through, unreadCount = count, manualUnread = manual)
        val row = pending.value.entries.fold(base) { item, operation -> operation.apply(item) }
        return if (row.archived) ConversationUnread(0) else row.unreadBadge
    }

    fun snapshot(ref: InboxRef): InboxItem? =
        (if (ref.kind == "team") projectedRows.value[ref.key]?.takeIf { it.ref == ref }
        else state.value.rows.firstOrNull { it.ref == ref } ?: projectedRows.value[ref.key]?.takeIf { it.ref == ref })
            ?.takeIf { it.localOnly || cloudFresh(ref) }

    suspend fun prime(ref: InboxRef) {
        val uid = owner ?: return
        try {
            val incoming = findCloud(ref.key, ref.generation)
            if (valid(uid) && incoming?.ref == ref) {
                verify(ref)
                val row = incoming.mergeTeamSnapshot(projection.value[ref.key])
                if (row.ref != ref) return
                primedRefs.add(ref)
                projection.update { it + (row.key to row) }
                cloudItems = cloudItems.map { if (it.ref == ref) row else it }
                publishRows()
                scheduleLeaseExpiry()
            }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { }
    }

    suspend fun restoreRemoteDraft(uid: String, host: String, session: String): String = draftLock.withLock {
        // A quick reopen must observe any queued clear from the previous owner.
        withContext(Dispatchers.IO) { store.value(uid, "remoteDraft:$host:$session").orEmpty() }
    }

    fun saveRemoteDraft(uid: String, host: String, session: String, text: String) {
        if (!valid(uid)) return
        scope.launch {
            draftLock.withLock { withContext(Dispatchers.IO) {
                store.setValue(uid, "remoteDraft:$host:$session", text.takeIf(String::isNotEmpty))
            } }
        }
    }

    private val draftLock = Mutex()


    fun setForeground(foreground: Boolean) {
        _foreground.value = foreground
        if (!foreground) _alert.value = null else {
            notifications.changed()
            pruneExpired()
            publishRows()
            scheduleLeaseExpiry()
            if (owner != null && accountVerifiedAt == 0L) refreshSoon()
            else scheduleRowPatch()
        }
        scheduleCloudRenewal()
        refreshPresence()
    }
    fun enter(owner: Any, ref: InboxRef) {
        presenceOwner = owner
        _activeKey.value = ref.key
        activeRef = ref
        _alert.value?.takeIf { it.disposition == InboxAlertDisposition.Inline && it.alert.ref != ref }?.let(::dismissAlert)
        refreshActiveAssistant()
        refreshPresence()
    }

    fun leave(owner: Any) {
        if (presenceOwner !== owner) return
        _activeKey.value?.let(::flushRead)
        activeAssistantLookup?.cancel()
        presenceOwner = null
        _activeKey.value = null
        activeRef = null
        _alert.value?.takeIf { it.disposition == InboxAlertDisposition.Inline }?.let(::dismissAlert)
        refreshPresence()
    }

    private var activeRef: InboxRef? = null
    private fun refreshPresence() {
        val uid = owner ?: return
        val ref = activeRef?.takeIf { it.generation > 0 }
        val foreground = _foreground.value
        presenceJob?.cancel()
        presenceJob = scope.launch {
            val deviceId = deviceIdSeed
            do {
                try {
                    request(uid, JSONObject().put("action", "presence").put("deviceId", deviceId)
                        .put("key", ref?.key ?: JSONObject.NULL).apply { ref?.let { put("generation", it.generation) } }
                        .put("foreground", foreground))
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) { }
                if (foreground) delay(25_000)
            } while (foreground && valid(uid))
        }
    }

    fun alertDisposition(ref: InboxRef): InboxAlertDisposition = when {
        !_foreground.value -> InboxAlertDisposition.System
        activeRef == ref -> InboxAlertDisposition.Inline
        else -> InboxAlertDisposition.Banner
    }

    fun showAlert(presentation: InboxAlertPresentation) { _alert.value = presentation }

    fun dismissAlert(presentation: InboxAlertPresentation) {
        _alert.compareAndSet(presentation, null)
    }

    fun confirmAlertDisplayed(presentation: InboxAlertPresentation) {
        if (_alert.value == presentation && _foreground.value && isNotificationOwner(presentation.uid) &&
            !notifications.hasSeen(presentation.alert.event) &&
            NotificationPrefsStore(context).load().allowsInboxKind(presentation.alert.kind)) {
            if (presentation.disposition == InboxAlertDisposition.Inline && activeRef != presentation.alert.ref) return
            presentation.displayed?.complete(Unit)
            AssistantInboxAlerts.presented(this, presentation)
        } else {
            dismissAlert(presentation)
        }
    }

    suspend fun interceptCloudAlert(uid: String, id: String, kind: String, expiresAt: Long): Boolean {
        if (!isNotificationOwner(uid) || notifications.awaitSeen(id)) return true
        val intended = activeRef?.takeIf { _foreground.value && it.generation > 0 } ?: return false
        if (withContext(Dispatchers.IO) { runCatching { store.delivered(uid, id, System.currentTimeMillis()) }.getOrDefault(false) }) return true
        if (!isNotificationOwner(uid) || notifications.hasSeen(id)) return true
        val entry = try { notifications.peekAuthorized(uid, id) }
        catch (failure: TeamMessageFailure) {
            if (failure.status in 400..499 && failure.status != 429) return true
            return false
        }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { return false }
        if (!isNotificationOwner(uid) || entry == null || entry.seen || notifications.hasSeen(id)) return true
        if (entry.kind != kind) return true
        if (entry.ref != intended || alertDisposition(intended) != InboxAlertDisposition.Inline) return false
        if (expiresAt <= System.currentTimeMillis() || !NotificationPrefsStore(context).load().allowsInboxKind(kind)) return true
        val shown = CompletableDeferred<Unit>()
        val presentation = InboxAlertPresentation(uid, InboxAlert(intended, id, kind, entry.through, entry.title, "",
            expiresAt, messageId = entry.messageId, taskId = entry.taskId), InboxAlertDisposition.Inline, shown)
        showAlert(presentation)
        var displayed = false
        try {
            displayed = withTimeoutOrNull(750) { shown.await(); true } ?: false
        } finally {
            if (!displayed) dismissAlert(presentation)
        }
        return displayed || !isNotificationOwner(uid) || notifications.hasSeen(id)
    }
    fun isRead(ref: InboxRef, through: Long): Boolean {
        if (through <= 0) return false
        val row = snapshot(ref)
        return (row?.readThrough ?: 0) >= through ||
            pending.value.entries.any { it.ref == ref && it.action == "markRead" && it.body.optLong("through") >= through }
    }

    fun isNotificationOwner(uid: String): Boolean =
        localOwner == uid && (if (owner == null) auth.currentUser == null else valid(uid))

    suspend fun findCloud(key: String, generation: Long): InboxItem? {
        if (generation == 0L) return localAssistantSource(key)

        val uid = owner ?: return null
        if (InboxRef.fromKey(key, generation) == null) return null
        return request(uid, JSONObject().put("action", "get").put("key", key).put("generation", generation))
            .optJSONObject("item")?.let(InboxItem::parse)?.takeIf { it.ref.generation == generation }
    }

    private fun localAssistantSource(key: String): InboxItem? =
        assistantSources[key]?.takeIf { it.route.local != null && it.item.ref.generation == 0L }
            ?.let { entry -> localAssistant.value.firstOrNull { it.ref == entry.item.ref } ?: entry.item }

    private fun assistantPreviewRouteAvailable(row: InboxItem): Boolean {
        if (localAssistantSource(row.key) != null) return assistantCloudAllowed(row.key)
        val host = assistantSources[row.key]?.route?.hostId ?: row.remoteHostId ?: row.ref.sourceId
        return com.lingxi.code.remote.RemoteControl.manager(context).hosts.value.hosts.any { it.hostId == host && it.paired }
    }

    fun isNoticeAuthorized(preview: InboxNoticePreview): Boolean {
        val now = System.currentTimeMillis()
        val target = preview.target
        if (preview.accountEpoch != accountEpoch || !target.isValid(now)) return false
        if (target.ref.generation == 0L) return localAssistantSource(target.ref.key)?.ref == target.ref
        val uid = owner ?: return false
        val grant = notifications.previewLease.value ?: return false
        if (target.ref.kind == "assistant" && !assistantPreviewRouteAvailable(preview.row)) return false
        return valid(uid) && grant.id == target.id && grant.ref == target.ref && now < grant.expiresAt && cloudFresh(target.ref, now)
    }

    suspend fun openNotice(entry: NotificationEntry, assistantPreview: suspend (InboxItem, InboxNoticeTarget) -> List<String>?): InboxNoticePreview? {
        val now = System.currentTimeMillis()
        val ref = entry.ref ?: return null
        val target = InboxNoticeTarget(ref, entry.id, entry.kind, entry.through, entry.lastActivityAt + NOTIFICATION_HISTORY_MS,
            entry.messageId, entry.taskId)
        if (!target.isValid(now)) return null
        val uid = owner
        val access = authorityEpoch
        val account = accountEpoch
        if (target.ref.generation == 0L) {
            val row = localAssistantSource(target.ref.key) ?: return null
            if (row.sourceCursor < target.through) return null
            val bodies = assistantPreview(row, target).orEmpty()
            return InboxNoticePreview(target, row, bodies, account).takeIf(::isNoticeAuthorized)
        }
        if (uid == null || !valid(uid)) return null
        val online = networkOnline
        val row = if (online) findCloud(ref.key, ref.generation) else snapshot(ref)
        if (row == null) {
            if (online && valid(uid) && authorityEpoch == access) invalidateCloud(uid, ref)
            return null
        }
        if (row.sourceCursor < target.through || !valid(uid)) return null
        val bodies = try {
            if (row.ref.kind == "assistant") {
                if (!assistantPreviewRouteAvailable(row)) return null
                assistantPreview(row, target) ?: return null
            }
            else if (online) threadPreview(uid, target) ?: return null else emptyList()
        } catch (failure: TeamMessageFailure) {
            if (failure.status == 403 || failure.code in sourceAuthorityErrors) invalidateCloud(uid, ref)
            throw failure
        }
        if (!valid(uid) || authorityEpoch != access) return null
        if (online && isCloudInboxLeaseFresh(now, System.currentTimeMillis())) {
            verify(ref, now)
            scheduleLeaseExpiry()
        }
        return InboxNoticePreview(target, row, bodies, account).takeIf(::isNoticeAuthorized)
    }

    private suspend fun threadPreview(uid: String, target: InboxNoticeTarget): List<String>? {
        val ref = target.ref
        val field = if (ref.kind == "service") "serviceId" else "teamId"
        val user = auth.currentUser?.takeIf { it.uid == uid } ?: return null
        val token = TeamHttp.idToken(auth, user) ?: return null
        if (!valid(uid)) return null
        if (target.taskId != null && (target.through == 0L || target.messageId == null)) {
            suspend fun execute(action: String, payload: JSONObject): JSONObject =
                TeamHttp.request("$TEAMS_API_ROOT/v1/teams/messages", token, JSONObject()
                    .put("schemaVersion", 1).put("commandId", java.util.UUID.randomUUID().toString())
                    .put(field, ref.sourceId).put("generation", ref.generation).put("action", action).put("payload", payload))
            val task = execute("getTask", JSONObject().put("taskId", target.taskId))
            if (task.optString("taskId") != target.taskId || task.optString("conversationId") != ref.conversationId) return null
            if (ref.kind == "team" && task.optString("state") == "awaiting_approval") {
                val held = execute("listHeldReplies", JSONObject().put("sharedBotIds", JSONArray().put(task.getString("sharedBotId")))
                    .put("conversationId", ref.conversationId))
                return com.lingxi.code.teams.TeamHeldAnswer.parse(held).firstOrNull { it.taskId == target.taskId && it.sharedBotId == task.getString("sharedBotId") }
                    ?.let { listOf(it.text) }.orEmpty()
            }
            return emptyList()
        }
        if (target.through == 0L) return emptyList()
        val response = TeamHttp.request("$TEAMS_API_ROOT/v1/teams/messages", token,
            JSONObject().put("action", "noticeMessage").put(field, ref.sourceId).put("generation", ref.generation)
                .put("conversationId", ref.conversationId).put("seq", target.through).put("messageId", target.messageId))
        val raw = response.getJSONArray("messages")
        if (raw.length() != 1) return null
        val anchor = com.lingxi.code.teams.TeamMessage.parse(raw.getJSONObject(0))
            .takeIf { it.seq == target.through && (target.messageId == null || it.id == target.messageId) && !it.recalled }
            ?: return null
        return listOf(anchor.text)
    }

    private suspend fun request(uid: String, body: JSONObject): JSONObject {
        val epoch = authorityEpoch
        val action = body.optString("action")
        val user = auth.currentUser?.takeIf { it.uid == uid } ?: throw CancellationException()
        val token = try {
            TeamHttp.idToken(auth, user) ?: throw TeamMessageFailure("SIGN_IN_REQUIRED", 401)
        } catch (failure: Exception) {
            if (valid(uid) && (failure is com.google.firebase.auth.FirebaseAuthInvalidUserException || failure is TeamMessageFailure && failure.status == 401)) {
                invalidateCloud(uid)
                throw TeamMessageFailure("SIGN_IN_REQUIRED", 401)
            }
            throw failure
        }
        if (!valid(uid)) throw CancellationException()
        val result = try {
            TeamHttp.request("$TEAMS_API_ROOT/v1/inbox", token, body)
        } catch (failure: TeamMessageFailure) {
            if (valid(uid)) {
                val ref = InboxRef.fromKey(body.optString("key"), body.optLong("generation", -1))
                if (failure.status == 401 || failure.status == 403 && action in setOf("list", "accountPreferences", "markAllRead", "notices", "notificationItems", "notificationCount", "teamUnread")) {
                    invalidateCloud(uid)
                } else if (ref != null && (failure.status == 403 || failure.code in sourceAuthorityErrors)) {
                    invalidateCloud(uid, ref)
                }
            }
            throw failure
        }
        if (!valid(uid) || action in setOf("get", "list", "inboxItems", "teamUnread", "peerReceipt", "notice", "notices", "notificationCount", "notificationItems") && epoch != authorityEpoch) throw CancellationException()
        return result
    }

    companion object {
        private val firestoreAuthorityErrors = setOf(FirebaseFirestoreException.Code.UNAUTHENTICATED, FirebaseFirestoreException.Code.PERMISSION_DENIED)
        private val sourceAuthorityErrors = setOf("STALE_MEMBERSHIP", "SOURCE_ACCESS_REQUIRED", "CONVERSATION_REQUIRED", "MEMBERSHIP_REQUIRED",
            "INBOX_ITEM_MISSING", "SERVICE_ENTRY_REQUIRED", "SERVICE_WITHDRAWN", "INBOX_AUTHORITY_GONE", "SOURCE_NOT_FOUND", "STALE_GENERATION")
        private val terminalErrors = sourceAuthorityErrors + setOf("UNAUTHENTICATED", "PERMISSION_DENIED", "SIGN_IN_REQUIRED",
            "INVALID_INBOX_REF", "INVALID_INPUT", "NOT_FOUND", "INVALID_READ_CURSOR", "MANUAL_REVISION_REQUIRED", "MANUAL_REVISION_CONFLICT", "PREFERENCE_REVISION_CONFLICT", "OPERATION_CONFLICT")

        @Volatile private var instance: InboxController? = null
        fun get(context: Context): InboxController = instance ?: synchronized(this) {
            instance ?: InboxController(context.applicationContext, FirebaseAuth.getInstance(), FirebaseFirestore.getInstance())
                .also { instance = it }
        }
        fun cached(): InboxController? = instance
    }
}
