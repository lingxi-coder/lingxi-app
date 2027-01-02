package com.lingxi.code.remote

import com.lingxi.code.account.AccountTokens
import com.lingxi.code.bindings.android.RemoteFileFfi
import android.content.Context
import android.os.Build
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.BuildConfig
import com.lingxi.code.bots.BotsLogic
import com.lingxi.code.bots.BotsBadge
import com.lingxi.code.bots.BotsRecorder
import com.lingxi.code.bots.BotsStores
import com.lingxi.code.bindings.android.AndroidRemoteControlClient
import com.lingxi.code.bindings.android.BotDesktopGrantInterface
import com.lingxi.code.bindings.android.AndroidRemoteBotsListener
import com.lingxi.code.bindings.android.AndroidRemoteKeyStore
import com.lingxi.code.bindings.android.AndroidRemoteListener
import com.lingxi.code.bindings.android.AndroidRemoteMediaConfigProvider
import com.lingxi.code.bindings.android.AndroidNativeMediaHost
import com.lingxi.code.bindings.android.RemoteMediaConfigRequestFfi
import com.lingxi.code.bindings.android.RemoteMediaConfigFfi
import com.lingxi.code.bindings.android.RemoteBotThreadsStateFfi
import com.lingxi.code.bindings.android.RemoteBotWorkspacesFfi
import com.lingxi.code.bindings.android.RemoteBotRoutineFfi
import com.lingxi.code.bindings.android.RemoteBotsStateFfi
import com.lingxi.code.bindings.android.AndroidRemoteTokenProvider
import com.lingxi.code.bindings.android.RemoteConnectionPhaseFfi
import com.lingxi.code.bindings.android.RemoteConnectionStateFfi
import com.lingxi.code.bindings.android.RemoteFfiException
import com.lingxi.code.bindings.android.RemoteHostFfi
import com.lingxi.code.bindings.android.RemoteLocalAppFfi
import com.lingxi.code.bindings.android.RemoteLocalAppOpenFfi
import com.lingxi.code.bindings.android.RemotePermissionModeFfi
import com.lingxi.code.bindings.android.RemotePromptImageFfi
import com.lingxi.code.bindings.android.RemoteSessionErrorFfi
import com.lingxi.code.bindings.android.RemoteSessionSummaryFfi
import com.lingxi.code.bindings.android.RemoteSessionUpdateFfi
import com.lingxi.code.bindings.android.RemoteTransportFfi
import com.lingxi.code.bindings.android.buildAndroidRemoteControlClient
import com.lingxi.code.bindings.android.defaultRemoteMediaConfig
import com.lingxi.code.bindings.client.ReasoningSelectionDto
import com.lingxi.code.conversation.RemoteSessionPort
import com.lingxi.code.push.PushRegistration
import com.lingxi.code.voice.audio.AndroidNativeMediaHostProvider
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** The Firebase user Remote Control signs in as, and the ID tokens its requests carry. */
interface RemoteAccount {
    /** The signed-in user's uid, or null when signed out. */
    val uid: StateFlow<String?>

    suspend fun idToken(forceRefresh: Boolean): String
}

/** [RemoteAccount] over the app's existing Firebase Auth user (see `AccountViewModel`). */
class FirebaseRemoteAccount(private val auth: FirebaseAuth = FirebaseAuth.getInstance()) : RemoteAccount {
    private val mutableUid = MutableStateFlow(auth.currentUser?.uid)
    override val uid: StateFlow<String?> = mutableUid.asStateFlow()

    init {
        // The singleton lives as long as the process, like `PushRegistration`'s listener.
        auth.addAuthStateListener { mutableUid.value = it.currentUser?.uid }
    }

    override suspend fun idToken(forceRefresh: Boolean): String {
        val user = auth.currentUser ?: throw IllegalStateException("not signed in")
        if (BuildConfig.DEBUG) android.util.Log.d("RemoteControl", "Requesting account token; refresh=$forceRefresh")
        return try {
            checkNotNull(AccountTokens.token(auth, user, forceRefresh)) { "no ID token" }.also {
                if (BuildConfig.DEBUG) android.util.Log.d("RemoteControl", "Account token ready")
            }
        } catch (error: Exception) {
            if (BuildConfig.DEBUG) android.util.Log.d("RemoteControl", "Account token failed: ${error.javaClass.simpleName}")
            throw error
        }
    }
}

/** What the app uses of the generated client; tests substitute it. */
interface RemoteClientPort {
    suspend fun prepareFile(sessionId: String, path: String, name: String): RemoteFileFfi
    suspend fun uploadFile(file: RemoteFileFfi, path: String): RemoteFileFfi
    suspend fun downloadFile(file: RemoteFileFfi, path: String): RemoteFileFfi
    suspend fun listFiles(sessionId: String): List<RemoteFileFfi>
    fun fileProgress(transferId: String): ULong
    fun cancelFile(transferId: String)
    suspend fun sendPromptWithFiles(sessionId: String, text: String, images: List<com.lingxi.code.bindings.android.RemotePromptImageFfi>, fileRefs: List<String>)

    fun setPushInstallationId(id: String?)
    suspend fun botComputers(): List<RemoteHostFfi> = throw UnsupportedOperationException()
    suspend fun grantBotDesktop(botId: String, name: String, host: RemoteHostFfi): BotDesktopGrantInterface =
        throw UnsupportedOperationException()
    suspend fun watchHosts()
    suspend fun stopWatchingHosts()
    suspend fun connect(hostId: String)
    suspend fun disconnect()
    suspend fun retry()
    suspend fun nudge()
    fun connectionState(): RemoteConnectionStateFfi?
    fun sessions(): List<RemoteSessionSummaryFfi>?
    suspend fun forgetHost(hostId: String)
    suspend fun repairHost(hostId: String)
    suspend fun attachSession(sessionId: String)
    suspend fun detachSession(sessionId: String)
    suspend fun setSessionForeground(sessionId: String, foreground: Boolean)
    suspend fun loadOlderMessages(sessionId: String)
    suspend fun sessionActivityPage(sessionId: String, after: ULong): String = error("remote activity unavailable")
    suspend fun sessionActivityPreview(sessionId: String, through: ULong): String = error("remote activity preview unavailable")
    suspend fun fetchImage(sessionId: String, imageRef: String): com.lingxi.code.bindings.android.RemoteImageFfi
    suspend fun fetchImageVariant(sessionId: String, imageRef: String, thumbnail: Boolean) = fetchImage(sessionId, imageRef)
    suspend fun sendPrompt(sessionId: String, text: String, images: List<com.lingxi.code.bindings.android.RemotePromptImageFfi>)
    suspend fun retryPrompt(sessionId: String, promptId: String)
    suspend fun dismissPrompt(sessionId: String, promptId: String)
    suspend fun botVoice(sessionId: String, commandJson: String): String
    suspend fun submitVoice(sessionId: String, text: String): ULong
    suspend fun voiceResult(sessionId: String, turnId: ULong): String?
    suspend fun cancelVoice(sessionId: String, turnId: ULong): Unit
    suspend fun cancelTurn(sessionId: String)
    suspend fun respondPermission(sessionId: String, requestId: ULong, allow: Boolean)
    suspend fun answerQuestion(sessionId: String, requestId: ULong, answers: Map<String, String>)
    suspend fun cancelQuestion(sessionId: String, requestId: ULong)
    suspend fun setModel(sessionId: String, model: String)
    suspend fun setReasoning(sessionId: String, selection: ReasoningSelectionDto)
    suspend fun setPermissionMode(sessionId: String, mode: com.lingxi.code.bindings.android.RemotePermissionModeFfi)
    suspend fun providerAccountCommand(requestJson: String, credential: String?): String =
        error("remote host account management unavailable")
    suspend fun decisionSettings(requestJson: String, credential: String?): String =
        error("remote Decision settings unavailable")
    suspend fun listApps(): List<RemoteLocalAppFfi> = throw UnsupportedOperationException()
    suspend fun openApp(appId: String): RemoteLocalAppOpenFfi = throw UnsupportedOperationException()
    suspend fun listModels(): com.lingxi.code.bindings.android.RemoteModelsFfi
    fun setBotsListener(listener: AndroidRemoteBotsListener?)
    suspend fun activateBotThreads(botId: String)
    fun deactivateBotThreads(botId: String)
    suspend fun createBotThread(botId: String): String
    suspend fun createBotThreadInFolder(botId: String, workspaceId: String): String
    suspend fun botRoutines(botId: String): List<RemoteBotRoutineFfi>
    suspend fun setBotRoutineWorkspace(botId: String, routine: RemoteBotRoutineFfi, workspaceId: String?): List<RemoteBotRoutineFfi>
    suspend fun botWorkspaces(botId: String, action: BotFolderAction): RemoteBotWorkspacesFfi
    fun botOfThread(sessionId: String): String?
    fun promptOriginBotName(sessionId: String, turnId: ULong): String?
    suspend fun close()
}

/** The computers of the user as the host list shows them. */
data class RemoteHostsState(
    val hosts: List<RemoteHostFfi> = emptyList(),
    val loaded: Boolean = false,
    val error: String? = null,
)

/** The current computer's sessions; [hostId] says whose they are. */
data class RemoteSessionsState(
    val hostId: String? = null,
    val sessions: List<RemoteSessionSummaryFfi>? = null,
)

/** The current computer's Bots; [hostId] says whose they are. */
data class RemoteBotsState(
    val hostId: String? = null,
    val bots: RemoteBotsStateFfi = RemoteBotsStateFfi.Unknown,
)

/** The chats of the Bots the screens have shown on the current computer, by Bot id; [hostId] says whose they are. */
data class RemoteBotChatsState(
    val hostId: String? = null,
    val byBot: Map<String, RemoteBotThreadsStateFfi> = emptyMap(),
)

/** How a [RemoteClientPort] is made for one user; the production one calls the FFI. */
fun interface RemoteClientFactory {
    suspend fun build(uid: String, listener: AndroidRemoteListener): RemoteClientPort
}

/**
 * What the Bots tab keeps of the manager's traffic (the last-used computer, a snapshot of each computer's Bots and
 * chats). The manager only reports, in the order things happened and never for an account that has since changed;
 * the calls must not block. Every call has a do-nothing default.
 */
interface RemoteBotsObserver {
    /** The computer [uid] connected to last, or null; asked once per account, before its client is made. */
    suspend fun lastHostId(uid: String): String? = null

    /** The signed-in account is now [uid] (null = signed out). */
    fun onAccount(uid: String?) {}

    /** The connection to [hostId] became ready for [uid]. */
    fun onConnected(uid: String, hostId: String) {}

    /** The connected computer [hostId] delivered its Bots. */
    fun onBots(uid: String, hostId: String, state: RemoteBotsStateFfi) {}

    /** The connected computer [hostId] delivered the chats of its Bot [botId]. */
    fun onBotThreads(uid: String, hostId: String, botId: String, state: RemoteBotThreadsStateFfi) {}

    /** [uid] forgot [hostId] on this phone. */
    fun onForgotten(uid: String, hostId: String) {}

    companion object {
        val None: RemoteBotsObserver = object : RemoteBotsObserver {}
    }
}

/**
 * The one Remote Control client of the process: it is made for the signed-in
 * user, remade when the account changes, and turns the client's callbacks into
 * state the screens collect. The client runs nothing until a screen asks for a
 * computer; [closeConnection] ends it when the screens go away, and
 * [scheduleCloseConnection] ends it a while after the Bots tab was left.
 */
class RemoteControlManager(
    private val scope: CoroutineScope,
    private val account: RemoteAccount,
    private val factory: RemoteClientFactory,
    private val pushInstallationId: () -> String?,
    private val observer: RemoteBotsObserver = RemoteBotsObserver.None,
) {
    private val mutableHosts = MutableStateFlow(RemoteHostsState())
    private val mutableConnection = MutableStateFlow<RemoteConnectionStateFfi?>(null)
    private val connectionEpoch = AtomicInteger(0)
    private val appRequestLock = Any()
    private class ForgetBarrier(val hostId: String, val client: RemoteClientPort, var state: RemoteConnectionStateFfi?) {
        var pending = 0
        var succeeded = false
        var departed = state?.hostId != hostId || state?.phase == RemoteConnectionPhaseFfi.IDLE
    }
    private val forgetBarriers = mutableListOf<ForgetBarrier>()
    private val mutableSessions = MutableStateFlow(RemoteSessionsState())
    private val mutableBots = MutableStateFlow(RemoteBotsState())
    private val mutableBotChats = MutableStateFlow(RemoteBotChatsState())
    private data class ClientBinding(val uid: String, val client: RemoteClientPort)
    private data class SessionKey(val uid: String, val hostId: String, val sessionId: String)
    private class SessionDelivery(val epoch: Int, val update: RemoteSessionUpdateFfi)
    private val mutableClient = MutableStateFlow<ClientBinding?>(null)
    private val sinks = ConcurrentHashMap<SessionKey, CopyOnWriteArrayList<Channel<SessionDelivery>>>()
    private val departingPages = ConcurrentHashMap.newKeySet<SessionKey>()

    internal fun setPageVisible(ownerUid: String?, hostId: String, sessionId: String, visible: Boolean) {
        val key = SessionKey(ownerUid ?: return, hostId, sessionId)
        synchronized(appRequestLock) {
            if (visible) departingPages.remove(key)
            else if (sinks.containsKey(key)) departingPages.add(key)
        }
    }
    private val generation = AtomicInteger()
    private val screenGeneration = AtomicInteger()
    private val sessionLifecycle = Mutex()
    private val sessionOperations = MutableStateFlow(0)
    @Volatile private var appForeground = true
    private val foregroundEpoch = AtomicInteger()

    private val mutableLastHostId = MutableStateFlow<String?>(null)
    private val graceLock = Any()
    private var graceJob: Job? = null

    val hosts: StateFlow<RemoteHostsState> = mutableHosts.asStateFlow()
    val connection: StateFlow<RemoteConnectionStateFfi?> = mutableConnection.asStateFlow()
    val sessions: StateFlow<RemoteSessionsState> = mutableSessions.asStateFlow()
    val bots: StateFlow<RemoteBotsState> = mutableBots.asStateFlow()
    val botChats: StateFlow<RemoteBotChatsState> = mutableBotChats.asStateFlow()

    /**
     * The computer the signed-in user was last connected to, kept across launches (null while signed out, and until one
     * has connected). Known by the time any computer is listed, so it can be compared with the list.
     */
    val lastHostId: StateFlow<String?> = mutableLastHostId.asStateFlow()

    /** Chats waiting for the user on the connected computer: the Bots tab's badge (0 while nothing is connected). */
    val waitingChats: StateFlow<Int> = combine(mutableConnection, mutableBots) { connection, bots -> BotsLogic.waitingChats(connection, bots) }
        .stateIn(scope, SharingStarted.Eagerly, 0)

    /** The signed-in uid, or null when the screens must ask the user to sign in. */
    val uid: StateFlow<String?> get() = account.uid

    init {
        scope.launch {
            var previous: String? = null
            account.uid.collect { uid ->
                if (uid != previous) {
                    previous = uid
                    rebuild(uid)
                }
            }
        }
    }

    private suspend fun rebuild(uid: String?) {
        // A teardown scheduled for the previous account must not end the next one's connection.
        cancelScheduledClose()
        observer.onAccount(uid)
        val (mine, previous, oldSinks) = synchronized(appRequestLock) {
            val next = generation.incrementAndGet()
            forgetBarriers.clear()
            connectionEpoch.incrementAndGet()
            val old = mutableClient.getAndUpdate { null }
            val oldSinks = sinks.values.flatMap { it.toList() }
            sinks.clear()
            departingPages.clear()
            mutableHosts.value = RemoteHostsState()
            mutableConnection.value = null
            mutableSessions.value = RemoteSessionsState()
            mutableBots.value = RemoteBotsState()
            mutableBotChats.value = RemoteBotChatsState()
            mutableLastHostId.value = null
            Triple(next, old, oldSinks)
        }
        oldSinks.forEach { it.cancel() }
        previous?.let { old ->
            runCatching { old.client.setBotsListener(null) }
            runCatching { old.client.close() }
        }
        if (uid == null) return
        // Asked before the client exists, so no computer can be listed before the last-used one is known.
        val remembered = try {
            observer.lastHostId(uid)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        synchronized(appRequestLock) {
            if (mine == generation.get() && account.uid.value == uid && mutableLastHostId.value == null) mutableLastHostId.value = remembered
        }
        val listener = ManagerListener(mine, uid)
        val client = try {
            factory.build(uid, listener)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            synchronized(appRequestLock) {
                if (account.uid.value == uid && mine == generation.get()) {
                    mutableHosts.value = RemoteHostsState(error = error.message ?: error.javaClass.simpleName)
                }
            }
            return
        }
        client.setPushInstallationId(pushInstallationId())
        client.setBotsListener(ManagerBotsListener(mine, uid))
        val installed = synchronized(appRequestLock) {
            if (mine != generation.get() || account.uid.value != uid) false
            else {
                mutableClient.value = ClientBinding(uid, client)
                true
            }
        }
        if (!installed) {
            runCatching { client.setBotsListener(null) }
            runCatching { client.close() }
        }
    }

    private suspend fun client(expectedUid: String? = account.uid.value): RemoteClientPort {
        val owner = checkNotNull(expectedUid) { "not signed in" }
        // A suspended caller must never resume with a different user's client.
        return combine(mutableClient, account.uid) { binding, uid ->
            if (uid != owner) throw CancellationException("remote account changed")
            binding?.takeIf { it.uid == owner }
        }.filterNotNull().first().client
    }

    // The device panel must not replace the regular viewer, its host watch or its stored pairing.
    internal suspend fun botComputers(owner: String): List<RemoteHostFfi> =
        client(owner).botComputers().also { check(account.uid.value == owner) }

    internal suspend fun grantBotDesktop(owner: String, botId: String, name: String, host: RemoteHostFfi): BotDesktopGrantInterface {
        val bound = client(owner)
        val grant = bound.grantBotDesktop(botId, name, host)
        if (account.uid.value != owner || mutableClient.value?.client !== bound) {
            grant.revoke()
            throw CancellationException("remote account changed")
        }
        return grant
    }

    /** Keep the list of computers current while the host list is shown. */
    suspend fun watchHosts() {
        screenGeneration.incrementAndGet()
        sessionLifecycle.withLock { client().watchHosts() }
    }

    suspend fun stopWatchingHosts() {
        mutableClient.value?.client?.stopWatchingHosts()
    }

    /** Dial [hostId]; dialling the one already connected only nudges it. */
    suspend fun connect(hostId: String) {
        connectionEpoch.incrementAndGet()
        screenGeneration.incrementAndGet()
        sessionLifecycle.withLock {
            awaitSessionOperations()
            client().connect(hostId)
        }
    }

    /** Pair again after the computer removed this device. */
    suspend fun repair(hostId: String) = sessionLifecycle.withLock {
        awaitSessionOperations()
        client().repairHost(hostId)
    }

    suspend fun retry() = client().retry()

    suspend fun forget(hostId: String) {
        val owner = checkNotNull(account.uid.value) { "not signed in" }
        // Capture the account before waiting for its client; a later account
        // must never receive this operation or its completion.
        val bound = mutableClient.value?.takeIf { it.uid == owner }?.client ?: client(owner)
        // Block new app requests before the FFI call can suspend. Forgetting a
        // different computer must not invalidate work on the current one.
        val barrier = synchronized(appRequestLock) {
            if (account.uid.value != owner || mutableClient.value?.client !== bound) throw CancellationException("remote account changed")
            val state = bound.connectionState()
            val current = forgetBarriers.firstOrNull { it.hostId == hostId && it.client === bound }
                ?: ForgetBarrier(hostId, bound, state).also { forgetBarriers.add(it) }
            if (current.departed && state?.hostId == hostId && state.phase != RemoteConnectionPhaseFfi.IDLE) {
                current.state = state
                current.departed = false
            }
            current.pending++
            if (state?.hostId == hostId) connectionEpoch.incrementAndGet()
            current
        }
        var succeeded = false
        try {
            bound.forgetHost(hostId)
            succeeded = true
            synchronized(appRequestLock) {
                if (account.uid.value == owner && mutableClient.value?.client === bound) {
                    mutableHosts.update { state -> state.copy(hosts = state.hosts.map { if (it.hostId == hostId) it.copy(paired = false) else it }) }
                    if (mutableLastHostId.value == hostId) mutableLastHostId.value = null
                }
            }
            observer.onForgotten(owner, hostId)
        } finally {
            synchronized(appRequestLock) {
                if (forgetBarriers.contains(barrier)) {
                    barrier.pending--
                    barrier.succeeded = barrier.succeeded || succeeded
                    // On failure, allow a retry when no other forget remains.
                    // A successful forget stays blocked until the old connection departs.
                    if (barrier.pending == 0 && (!barrier.succeeded || barrier.departed)) forgetBarriers.remove(barrier)
                }
            }
        }
    }

    /** The screens went away: end the connection and stop watching. */
    fun closeConnection() {
        cancelScheduledClose()
        endConnection()
    }

    /**
     * The Bots tab was left: end the connection and stop watching [graceMs] from now (section 4.4), unless the tab is
     * entered again first ([cancelScheduledClose]). A second call starts the wait over.
     */
    fun scheduleCloseConnection(graceMs: Long = LEAVE_GRACE_MS) {
        if (graceMs <= 0) return closeConnection()
        synchronized(graceLock) {
            graceJob?.cancel()
            graceJob = scope.launch {
                delay(graceMs)
                // Only the teardown that is still the scheduled one may end the connection.
                val mine = currentCoroutineContext()[Job]
                if (synchronized(graceLock) { (graceJob === mine).also { if (it) graceJob = null } }) endConnection()
            }
        }
    }

    /** The Bots tab is shown again: whatever teardown was waiting is called off. */
    fun cancelScheduledClose() {
        synchronized(graceLock) {
            graceJob?.cancel()
            graceJob = null
        }
    }

    private fun endConnection() {
        connectionEpoch.incrementAndGet()
        val mine = screenGeneration.incrementAndGet()
        val binding = mutableClient.value ?: return
        scope.launch {
            sessionLifecycle.withLock {
                if (mine != screenGeneration.get() || mutableClient.value !== binding) return@withLock
                awaitSessionOperations()
                if (mine != screenGeneration.get() || mutableClient.value !== binding) return@withLock
                binding.client.stopWatchingHosts()
                // A new screen may have requested this client while cleanup
                // suspended. Its connect/watch runs after this lock is released.
                if (mine == screenGeneration.get() && mutableClient.value === binding) binding.client.disconnect()
            }
        }
    }

    /** Background teardown and foreground attachment share the same transport lock. */
    fun background() {
        foregroundEpoch.incrementAndGet()
        appForeground = false
        closeConnection()
    }

    fun foreground() {
        val resumeEpoch = foregroundEpoch.incrementAndGet()
        screenGeneration.incrementAndGet() // invalidate a background teardown still queued for this client
        appForeground = true
        cancelScheduledClose()
        val binding = mutableClient.value ?: return
        scope.launch {
            try {
              sessionLifecycle.withLock {
                if (!appForeground || resumeEpoch != foregroundEpoch.get() || mutableClient.value !== binding || account.uid.value != binding.uid) return@withLock
                awaitSessionOperations()
                if (!appForeground || resumeEpoch != foregroundEpoch.get() || mutableClient.value !== binding || account.uid.value != binding.uid) return@withLock
                val followed = sinks.entries.filter { it.key.uid == binding.uid && it.value.isNotEmpty() && it.key !in departingPages }.map { it.key }
                val host = followed.firstOrNull()?.hostId ?: return@withLock
                binding.client.connect(host)
                for (session in followed.filter { it.hostId == host }) {
                    if (!appForeground || resumeEpoch != foregroundEpoch.get() || mutableClient.value !== binding) return@withLock
                    binding.client.attachSession(session.sessionId)
                    if (!appForeground || resumeEpoch != foregroundEpoch.get() || mutableClient.value !== binding) return@withLock
                    if (session !in departingPages) binding.client.setSessionForeground(session.sessionId, true)
                }
              }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Resume can race an account change or a failed connection. Keep the offline source
                // and its draft; connection callbacks and the next explicit open own recovery.
            }
        }
    }

    /** The app is in front again or the network came back. */
    fun nudge() {
        scope.launch { mutableClient.value?.client?.nudge() }
    }

    /**
     * Follow [sessionId] of [hostId] for as long as the flow is collected, dialling
     * the computer first. The FFI callback is suspending and serialized. A
     * rendezvous keeps zero queued bytes even for a large replacement snapshot.
     */
    fun followSession(hostId: String, sessionId: String): Flow<RemoteSessionUpdateFfi> =
        followSession(hostId, sessionId, account.uid.value)

    /** A retained UI owner already has a collector; reconnect and attach it after reopening. */
    internal suspend fun reattachSession(hostId: String, sessionId: String, ownerUid: String?) {
        screenGeneration.incrementAndGet()
        sessionLifecycle.withLock {
            val client = client(ownerUid)
            val state = client.connectionState() ?: mutableConnection.value
            if (state?.hostId != hostId || state.phase == RemoteConnectionPhaseFfi.IDLE) {
                awaitSessionOperations()
                client.connect(hostId)
            }
            client.attachSession(sessionId)
        }
    }

    internal fun followSession(hostId: String, sessionId: String, ownerUid: String?): Flow<RemoteSessionUpdateFfi> = flow {
        screenGeneration.incrementAndGet()
        val key = SessionKey(checkNotNull(ownerUid) { "not signed in" }, hostId, sessionId)
        val sink = Channel<SessionDelivery>(Channel.RENDEZVOUS)
        val channels = synchronized(appRequestLock) {
            if (account.uid.value != ownerUid) throw CancellationException("remote account changed")
            sinks.getOrPut(key) { CopyOnWriteArrayList() }.also { it.add(sink) }
        }
        var bound: RemoteClientPort? = null
        try {
            sessionLifecycle.withLock {
                val client = client(ownerUid)
                bound = client
                val state = client.connectionState() ?: mutableConnection.value
                if (state?.hostId != hostId || state.phase == RemoteConnectionPhaseFfi.IDLE) {
                    awaitSessionOperations()
                    client.connect(hostId)
                }
                client.attachSession(sessionId)
            }
            for (delivery in sink) {
                // A reconnect may race a suspended send. Only cross JNI again if
                // the observed connection changed, and never under the account lock.
                if (delivery.epoch != connectionEpoch.get() &&
                    (bound?.connectionState()?.hostId ?: mutableConnection.value?.hostId) != hostId) continue
                val current = synchronized(appRequestLock) {
                    mutableClient.value?.client === bound && account.uid.value == ownerUid &&
                        sinks[key] === channels && sink in channels
                }
                if (current) emit(delivery.update)
            }
        } finally {
            synchronized(appRequestLock) { channels.remove(sink) }
            // close() can leave a pending rendezvous send suspended forever.
            sink.cancel()
            scope.launch {
                sessionLifecycle.withLock {
                    // A replacement collector may already own this attachment.
                    if (sinks[key]?.isNotEmpty() != true) {
                        awaitSessionOperations()
                        // A replacement may have registered while the old requests drained.
                        val retired = synchronized(appRequestLock) {
                            val removed = sinks[key] === channels && channels.isEmpty() && sinks.remove(key, channels)
                            if (removed) departingPages.remove(key)
                            removed
                        }
                        if (retired) {
                            bound?.let { client ->
                                if (client.connectionState()?.hostId?.let { it == hostId } != false) {
                                    runCatching { client.detachSession(sessionId) }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /**
     * Show the chats of [botId] of [hostId] for as long as the caller stays in here: dial the computer
     * unless it is the one connected, ask for the chats, and keep them current until the caller is
     * cancelled. The screens are counted per connection, so a connection made for another computer
     * since the last call needs the asking again, as a followed session needs its attaching. A failure
     * to ask is held as the chats' error; [retryBotChats] asks again.
     */
    suspend fun showBotChats(hostId: String, botId: String) = showBotChats(hostId, botId, account.uid.value)

    internal suspend fun showBotChats(hostId: String, botId: String, ownerUid: String?) {
        screenGeneration.incrementAndGet()
        val owner = checkNotNull(ownerUid) { "not signed in" }
        var bound: RemoteClientPort? = null
        try {
            sessionLifecycle.withLock {
                val client = client(owner)
                bound = client
                askForBotChats(client, hostId, botId)
            }
            awaitCancellation()
        } finally {
            bound?.let { client ->
                scope.launch {
                    sessionLifecycle.withLock {
                        // Another computer's connection has no count of this screen's to end.
                        if (client.connectionState()?.hostId?.let { it == hostId } != false) {
                            runCatching { client.deactivateBotThreads(botId) }
                        }
                    }
                }
            }
        }
    }

    /** List [botId]'s chats again: ending the screen's count and starting it again asks at once. */
    suspend fun retryBotChats(hostId: String, botId: String) {
        val owner = checkNotNull(account.uid.value) { "not signed in" }
        sessionLifecycle.withLock {
            val client = client(owner)
            client.deactivateBotThreads(botId)
            askForBotChats(client, hostId, botId)
        }
    }

    private suspend fun askForBotChats(client: RemoteClientPort, hostId: String, botId: String) {
        try {
            val state = client.connectionState() ?: mutableConnection.value
            if (state?.hostId != hostId || state.phase == RemoteConnectionPhaseFfi.IDLE) {
                awaitSessionOperations()
                client.connect(hostId)
            }
            client.activateBotThreads(botId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            val failure = RemoteSessionErrorFfi("internal", error.message ?: error.javaClass.simpleName)
            mutableBotChats.update { held ->
                val kept = if (held.hostId == hostId) held.byBot else emptyMap()
                RemoteBotChatsState(hostId, kept + (botId to RemoteBotThreadsStateFfi(kept[botId]?.threads, failure)))
            }
        }
    }

    /**
     * Start a chat with [botId] and return its session id. The chat is made on the computer whether
     * or not the caller waits for it; a caller that was cancelled is not told which chat it is.
     */
    suspend fun createBotThread(hostId: String, botId: String): String {
        val client = port(account.uid.value, hostId)
        val sessionId = withContext(NonCancellable) { client.createBotThread(botId) }
        // Leaving the block does not look at the caller: a screen that was left must not be taken to the chat.
        currentCoroutineContext().ensureActive()
        return sessionId
    }

    internal fun botFolderTarget(uid: String, hostId: String, botId: String) =
        BotFolderTarget(uid, hostId, botId, connectionEpoch.get())

    private suspend fun <T> folderRequest(target: BotFolderTarget, action: suspend (RemoteClientPort) -> T): T {
        currentCoroutineContext().ensureActive()
        val result = sessionOperation(target.uid, target.hostId) { client ->
            check(connectionEpoch.get() == target.epoch && client.connectionState()?.phase == RemoteConnectionPhaseFfi.READY)
            action(client)
        }
        currentCoroutineContext().ensureActive()
        check(account.uid.value == target.uid && connectionEpoch.get() == target.epoch)
        return result
    }

    internal suspend fun botWorkspaces(target: BotFolderTarget, current: RemoteBotWorkspacesFfi?, action: BotFolderAction): RemoteBotWorkspacesFfi {
        require(action.validFor(current))
        return folderRequest(target) { it.botWorkspaces(target.botId, action) }
    }

    internal suspend fun botRoutines(target: BotFolderTarget): List<RemoteBotRoutineFfi> =
        folderRequest(target) { it.botRoutines(target.botId) }

    internal suspend fun setBotRoutineWorkspace(
        target: BotFolderTarget,
        current: RemoteBotWorkspacesFfi,
        routine: RemoteBotRoutineFfi,
        workspaceId: String?,
    ): List<RemoteBotRoutineFfi> {
        require(workspaceId != routine.workspaceId && routine.routineId.isNotBlank())
        require(workspaceId == null || (workspaceId.isNotBlank() && current.workspaces.any { it.workspaceId == workspaceId }))
        return folderRequest(target) { it.setBotRoutineWorkspace(target.botId, routine, workspaceId) }
    }

    internal suspend fun createBotThreadInFolder(target: BotFolderTarget, current: RemoteBotWorkspacesFfi, workspaceId: String): String {
        require(workspaceId.isNotBlank() && current.workspaces.any { it.workspaceId == workspaceId })
        return folderRequest(target) { it.createBotThreadInFolder(target.botId, workspaceId) }
    }

    /** The Bot the chat [sessionId] of [hostId] belongs to, if the connection has been told which. */
    fun botOfThread(hostId: String, sessionId: String): String? =
        connectedClient(account.uid.value, hostId)?.botOfThread(sessionId)

    internal fun promptOriginBotName(ownerUid: String?, hostId: String, sessionId: String, turnId: ULong): String? =
        connectedClient(ownerUid, hostId)?.promptOriginBotName(sessionId, turnId)

    /** The client of [ownerUid] while it is connected to [hostId]; its Bot lookups are synchronous. */
    private fun connectedClient(ownerUid: String?, hostId: String): RemoteClientPort? {
        val client = mutableClient.value?.takeIf { it.uid == ownerUid }?.client ?: return null
        return client.takeIf { it.connectionState()?.hostId == hostId }
    }

    /** The calls of one followed session. */
    fun sessionPort(hostId: String, sessionId: String): RemoteSessionPort = ManagerSessionPort(this, hostId, sessionId, account.uid.value)

    internal suspend fun port(ownerUid: String?, hostId: String): RemoteClientPort {
        val client = client(ownerUid)
        val activeHost = client.connectionState()?.hostId ?: mutableConnection.value?.hostId
        check(activeHost == null || activeHost == hostId) { "remote computer changed" }
        return client
    }

    private suspend fun awaitSessionOperations() {
        sessionOperations.first { it == 0 }
    }

    /** Hold a host lease through the FFI call, including cancellation of its caller. */
    internal suspend fun <T> sessionOperation(
        ownerUid: String?, hostId: String, action: suspend (RemoteClientPort) -> T,
    ): T = withContext(NonCancellable) {
        val bound = sessionLifecycle.withLock {
            val owner = checkNotNull(ownerUid) { "not signed in" }
            check(account.uid.value == owner) { "remote account changed" }
            val client = checkNotNull(mutableClient.value?.takeIf { it.uid == owner }?.client) { "remote client unavailable" }
            check(client.connectionState()?.hostId == hostId) { "remote computer disconnected or changed" }
            sessionOperations.update { it + 1 }
            client
        }
        try {
            action(bound)
        } finally {
            sessionOperations.update { it - 1 }
        }
    }

    /** Bind each request to the account, host, and connection attempt that started it. */
    private suspend fun <T> appRequest(hostId: String, action: suspend (RemoteClientPort) -> T): T {
        val owner = checkNotNull(account.uid.value) { "not signed in" }
        val bound = port(owner, hostId)
        val (state, epoch) = synchronized(appRequestLock) {
            check(account.uid.value == owner && mutableClient.value?.client === bound) { "remote account changed" }
            val current = checkNotNull(bound.connectionState()) { "remote computer disconnected" }
            check(current.hostId == hostId && current.phase == RemoteConnectionPhaseFfi.READY) { "remote computer disconnected" }
            check(forgetBarriers.none { it.hostId == hostId && it.client === bound }) { "remote computer is being forgotten" }
            current to connectionEpoch.get()
        }
        val result = action(bound)
        synchronized(appRequestLock) {
            val current = bound.connectionState()
            check(account.uid.value == owner && mutableClient.value?.client === bound && connectionEpoch.get() == epoch &&
                forgetBarriers.none { it.hostId == hostId && it.client === bound } &&
                current?.hostId == hostId && current.phase == RemoteConnectionPhaseFfi.READY && current.attempt == state.attempt) {
                "remote computer or account changed"
            }
        }
        return result
    }

    suspend fun decisionSettings(hostId: String, requestJson: String, credential: String?): String =
        appRequest(hostId) { it.decisionSettings(requestJson, credential) }

    private suspend fun <T> localAppRequest(hostId: String, action: suspend (RemoteClientPort) -> T): T {
        com.lingxi.code.distribution.requireLocalApps()
        return appRequest(hostId, action)
    }

    suspend fun listApps(hostId: String): List<RemoteLocalAppFfi> = localAppRequest(hostId) { it.listApps() }

    suspend fun openApp(hostId: String, appId: String, revision: ULong): String = localAppRequest(hostId) { client ->
        val result = client.openApp(appId)
        val uri = runCatching { java.net.URI(result.url) }.getOrNull()
        check(result.appId == appId && result.revision == revision && result.expiresAt > System.currentTimeMillis().toULong() &&
            uri?.scheme.equals("https", ignoreCase = true) && !uri?.host.isNullOrBlank() && uri?.userInfo == null && !uri?.rawFragment.isNullOrBlank()) {
            "Invalid or expired application link"
        }
        result.url
    }

    /** A system document picker can outlive the peer. Wait for the existing
     * account/host to reconnect before starting file RPCs on return. */
    internal suspend fun filePort(ownerUid: String?, hostId: String, sessionReady: Flow<Boolean>): RemoteClientPort {
        return checkNotNull(withTimeoutOrNull(30_000) {
            val bound = port(ownerUid, hostId)
            bound.nudge()
            combine(mutableClient, mutableConnection, account.uid, sessionReady) { binding, _, uid, attached ->
                if (uid != ownerUid || binding?.client !== bound) throw CancellationException("remote account changed")
                val state = bound.connectionState()
                check(state?.hostId == null || state.hostId == hostId) { "remote computer changed" }
                if (state?.phase == RemoteConnectionPhaseFfi.READY) {
                    check(state.transport == RemoteTransportFfi.WEBRTC) { "File transfer requires a WebRTC connection" }
                    bound.takeIf { attached }
                } else null
            }.filterNotNull().first()
        }) { "Remote computer is still reconnecting; retry when connected" }
    }

    /** A peer can close just after readiness was observed. Original-file RPCs
     * retain their transfer identity/checkpoint, so retry them once on the same
     * authorized session after a transport closure. Never retry prompt sends. */
    internal suspend fun <T> fileOperation(
        ownerUid: String?, hostId: String, sessionReady: Flow<Boolean>,
        action: suspend (RemoteClientPort) -> T,
    ): T {
        val bound = filePort(ownerUid, hostId, sessionReady)
        val attempt = bound.connectionState()?.attempt
        try {
            return action(bound)
        } catch (error: RemoteFfiException) {
            if (!closedFileTransport(error)) throw error
        }
        // A file-only closure does not restart the healthy control peer. Wait
        // for evidence of an actual peer transition, never reuse its dead lane.
        val resumed = withTimeoutOrNull(30_000) {
            combine(mutableClient, mutableConnection, account.uid) { binding, _, uid ->
                if (uid != ownerUid || binding?.client !== bound) throw CancellationException("remote account changed")
                val state = bound.connectionState()
                check(state?.hostId == null || state.hostId == hostId) { "remote computer changed" }
                state?.takeIf { it.phase != RemoteConnectionPhaseFfi.READY || it.attempt != attempt }
            }.filterNotNull().first()
            filePort(ownerUid, hostId, sessionReady)
        } ?: throw IllegalStateException("File connection closed. Exit Remote Control and reconnect, then retry.")
        if (resumed !== bound) throw CancellationException("remote account changed")
        try {
            return action(resumed)
        } catch (error: RemoteFfiException) {
            if (closedFileTransport(error)) throw IllegalStateException("File connection closed. Exit Remote Control and reconnect, then retry.", error)
            throw error
        }
    }

    private fun closedFileTransport(error: RemoteFfiException): Boolean = when (error) {
        is RemoteFfiException.NotConnected -> true
        is RemoteFfiException.Rpc -> error.code == "closed"
        is RemoteFfiException.InvalidArgument -> error.message == "file channel closed" || error.message == "not connected" || error.message?.startsWith("closed:") == true
        else -> false
    }

    private inner class ManagerListener(private val mine: Int, private val ownerUid: String) : AndroidRemoteListener {
        override suspend fun onConnectionState(state: RemoteConnectionStateFfi) {
            var remembered = false
            synchronized(appRequestLock) {
                if (mine != generation.get() || account.uid.value != ownerUid) return
                forgetBarriers.forEach { barrier ->
                    if (barrier.hostId != state.hostId || barrier.state?.attempt != state.attempt ||
                        state.phase == RemoteConnectionPhaseFfi.IDLE ||
                        (barrier.state?.phase == RemoteConnectionPhaseFfi.READY && state.phase != RemoteConnectionPhaseFfi.READY)) {
                        barrier.departed = true
                    }
                }
                forgetBarriers.removeAll { it.pending == 0 && it.succeeded && it.departed }
                if (mutableConnection.value?.let { it.hostId != state.hostId || it.phase != state.phase || it.attempt != state.attempt } != false) connectionEpoch.incrementAndGet()
                mutableConnection.value = state
                if (state.hostId != mutableSessions.value.hostId) mutableSessions.value = RemoteSessionsState(state.hostId)
                if (state.hostId != mutableBots.value.hostId) mutableBots.value = RemoteBotsState(state.hostId)
                if (state.hostId != mutableBotChats.value.hostId) mutableBotChats.value = RemoteBotChatsState(state.hostId)
                // Written on every successful connect (section 4.4): the computer the next launch may dial by itself.
                if (state.phase == RemoteConnectionPhaseFfi.READY && mutableLastHostId.value != state.hostId) {
                    mutableLastHostId.value = state.hostId
                    remembered = true
                }
            }
            if (remembered) observer.onConnected(ownerUid, state.hostId)
        }

        override suspend fun onHosts(hosts: List<RemoteHostFfi>) {
            synchronized(appRequestLock) {
                if (mine == generation.get() && account.uid.value == ownerUid) mutableHosts.value = RemoteHostsState(hosts, loaded = true)
            }
        }

        override suspend fun onHostsFailed(message: String) {
            synchronized(appRequestLock) {
                if (mine == generation.get() && account.uid.value == ownerUid) mutableHosts.update { it.copy(loaded = true, error = message) }
            }
        }

        override suspend fun onSessions(hostId: String, sessions: List<RemoteSessionSummaryFfi>) {
            synchronized(appRequestLock) {
                if (mine == generation.get() && account.uid.value == ownerUid) mutableSessions.value = RemoteSessionsState(hostId, sessions)
            }
        }

        override suspend fun onSessionUpdate(update: RemoteSessionUpdateFfi) {
            if (mine != generation.get() || account.uid.value != ownerUid) return
            val binding = mutableClient.value ?: return
            val epoch = connectionEpoch.get()
            val hostId = binding.client.connectionState()?.hostId ?: mutableConnection.value?.hostId ?: return
            val recipients = synchronized(appRequestLock) {
                if (mine != generation.get() || account.uid.value != ownerUid || mutableClient.value !== binding) return
                sinks[SessionKey(ownerUid, hostId, update.sessionId)]?.toList() ?: return
            }
            val delivery = SessionDelivery(epoch, update)
            // Rust acknowledges the delta when this callback returns. Suspend outside
            // the account lock. Cancellation of a single collector must not end the
            // native listener or lose the update for remaining subscribers.
            for (sink in recipients) {
                try {
                    sink.send(delivery)
                } catch (_: CancellationException) {
                    currentCoroutineContext().ensureActive()
                }
            }
        }
    }

    private inner class ManagerBotsListener(private val mine: Int, private val ownerUid: String) : AndroidRemoteBotsListener {
        override suspend fun onBots(hostId: String, state: RemoteBotsStateFfi) {
            val accepted = synchronized(appRequestLock) {
                (mine == generation.get() && account.uid.value == ownerUid).also { if (it) mutableBots.value = RemoteBotsState(hostId, state) }
            }
            if (accepted) observer.onBots(ownerUid, hostId, state)
        }

        override suspend fun onBotThreads(hostId: String, botId: String, state: RemoteBotThreadsStateFfi) {
            synchronized(appRequestLock) {
                if (mine != generation.get() || account.uid.value != ownerUid) return
                mutableBotChats.update { held ->
                    RemoteBotChatsState(hostId, (if (held.hostId == hostId) held.byBot else emptyMap()) + (botId to state))
                }
            }
            observer.onBotThreads(ownerUid, hostId, botId, state)
        }
    }

    companion object {
        /** The default Realtime Database instance of the LingXi Firebase project. */
        const val DATABASE_URL = "https://lingxi-5e4b2-default-rtdb.firebaseio.com"

        /** How long the connection outlives the Bots tab (section 11); a chat page open in the tab keeps it for as long. */
        const val LEAVE_GRACE_MS = 60_000L
    }
}

private class ManagerSessionPort(
    private val manager: RemoteControlManager,
    private val hostId: String,
    private val sessionId: String,
    private val ownerUid: String?,
) : RemoteSessionPort {
    private suspend fun <T> operation(action: suspend (RemoteClientPort) -> T): T =
        manager.sessionOperation(ownerUid, hostId, action)
    override fun follow() = manager.followSession(hostId, sessionId, ownerUid)
    override fun setPageVisible(visible: Boolean) = manager.setPageVisible(ownerUid, hostId, sessionId, visible)
    override suspend fun setForeground(foreground: Boolean) = operation { it.setSessionForeground(sessionId, foreground) }
    override suspend fun loadOlder() = operation { it.loadOlderMessages(sessionId) }
    override suspend fun sessionActivityPage(after: ULong) = operation { it.sessionActivityPage(sessionId, after) }
    override suspend fun sessionActivityPreview(through: ULong) = operation { it.sessionActivityPreview(sessionId, through) }
    override suspend fun fetchImage(imageRef: String) = operation { it.fetchImage(sessionId, imageRef) }
    override suspend fun fetchImageVariant(imageRef: String, thumbnail: Boolean) =
        operation { it.fetchImageVariant(sessionId, imageRef, thumbnail) }
    override suspend fun sendPrompt(text: String, images: List<RemotePromptImageFfi>) =
        operation { it.sendPrompt(sessionId, text, images) }
    override suspend fun retryPrompt(promptId: String) = operation { it.retryPrompt(sessionId, promptId) }
    override suspend fun dismissPrompt(promptId: String) = operation { it.dismissPrompt(sessionId, promptId) }
    override suspend fun cancelTurn() = operation { it.cancelTurn(sessionId) }
    override suspend fun respondPermission(requestId: ULong, allow: Boolean) =
        operation { it.respondPermission(sessionId, requestId, allow) }
    override suspend fun answerQuestion(requestId: ULong, answers: Map<String, String>) =
        operation { it.answerQuestion(sessionId, requestId, answers) }
    override suspend fun cancelQuestion(requestId: ULong) = operation { it.cancelQuestion(sessionId, requestId) }
    override suspend fun setModel(model: String) = operation { it.setModel(sessionId, model) }
    override suspend fun setReasoning(selection: ReasoningSelectionDto) = operation { it.setReasoning(sessionId, selection) }
    override suspend fun setPermissionMode(mode: RemotePermissionModeFfi) =
        operation { it.setPermissionMode(sessionId, mode) }
    override suspend fun providerAccountCommand(requestJson: String, credential: String?): String =
        operation { it.providerAccountCommand(requestJson, credential) }
    override suspend fun listModels() = operation { it.listModels() }
    override fun promptOriginBotName(turnId: ULong) = manager.promptOriginBotName(ownerUid, hostId, sessionId, turnId)
}

/** The production wiring: Firebase Auth, the Keystore-sealed key store, the generated client. */
object RemoteControl {
    @Volatile private var instance: RemoteControlManager? = null

    fun manager(context: Context): RemoteControlManager = instance ?: synchronized(this) {
        instance ?: create(context.applicationContext).also { instance = it }
    }

    fun background() { instance?.background() }
    fun foreground() { instance?.foreground() }

    private fun create(context: Context): RemoteControlManager {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val account = FirebaseRemoteAccount()
        val keys = DataStoreRemoteKeyStore.create(context, scope)
        val mediaHost = AndroidNativeMediaHostProvider.get(context)
        return RemoteControlManager(
            scope = scope,
            account = account,
            factory = FfiRemoteClientFactory(
                account,
                keys,
                deviceName(),
                mediaHost,
                AppRemoteMediaConfigProvider,
            ),
            pushInstallationId = { runCatching { PushRegistration.identity(context).id }.getOrNull() },
            observer = BotsRecorder(BotsStores.get(context), scope),
        ).also { BotsBadge.follow(it.waitingChats, scope) }
    }

    /** Shown next to the pairing code on the computer. */
    internal fun deviceName(): String =
        listOf(Build.MANUFACTURER, Build.MODEL).filter { !it.isNullOrBlank() }.joinToString(" ").ifBlank { "Android" }
}

private class FfiTokenProvider(private val account: RemoteAccount) : AndroidRemoteTokenProvider {
    override suspend fun idToken(forceRefresh: Boolean): String = try {
        account.idToken(forceRefresh)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (error: Exception) {
        throw RemoteFfiException.Token(error.message ?: error.javaClass.simpleName)
    }
}

internal class FfiRemoteClientFactory(
    private val account: RemoteAccount,
    private val keys: AndroidRemoteKeyStore,
    private val deviceName: String,
    private val mediaHost: AndroidNativeMediaHost,
    private val mediaConfigProvider: AndroidRemoteMediaConfigProvider,
) : RemoteClientFactory {
    override suspend fun build(uid: String, listener: AndroidRemoteListener): RemoteClientPort =
        FfiRemoteClientPort(
            buildAndroidRemoteControlClient(
                databaseUrl = RemoteControlManager.DATABASE_URL,
                uid = uid,
                deviceName = deviceName,
                appVersion = BuildConfig.VERSION_NAME,
                tokens = FfiTokenProvider(account),
                keys = keys,
                listener = listener,
                mediaHost = mediaHost,
                mediaConfigProvider = mediaConfigProvider,
            ),
        )
}

/** Android currently uses the product's public STUN defaults for media routes. */
private object AppRemoteMediaConfigProvider : AndroidRemoteMediaConfigProvider {
    override suspend fun resolve(request: RemoteMediaConfigRequestFfi): RemoteMediaConfigFfi =
        defaultRemoteMediaConfig()
}

/** [RemoteClientPort] over the generated [AndroidRemoteControlClient]. */
internal class FfiRemoteClientPort(private val client: AndroidRemoteControlClient) : RemoteClientPort {
    override suspend fun decisionSettings(requestJson: String, credential: String?): String =
        client.decisionSettings(requestJson, credential)

    override suspend fun providerAccountCommand(requestJson: String, credential: String?): String =
        client.providerAccountCommand(requestJson, credential)

    override suspend fun prepareFile(sessionId: String, path: String, name: String) = client.prepareFile(sessionId, path, name)
    override suspend fun uploadFile(file: RemoteFileFfi, path: String) = client.uploadFile(file, path)
    override suspend fun downloadFile(file: RemoteFileFfi, path: String) = client.downloadFile(file, path)
    override suspend fun listFiles(sessionId: String) = client.listFiles(sessionId)
    override fun fileProgress(transferId: String) = client.fileProgress(transferId)
    override fun cancelFile(transferId: String) = client.cancelFile(transferId)
    override suspend fun sendPromptWithFiles(sessionId: String, text: String, images: List<com.lingxi.code.bindings.android.RemotePromptImageFfi>, fileRefs: List<String>) = client.sendPromptWithFiles(sessionId, text, images, fileRefs)

    override fun setPushInstallationId(id: String?) = client.setPushInstallationId(id)
    override suspend fun botComputers() = client.listHosts()
    override suspend fun grantBotDesktop(botId: String, name: String, host: RemoteHostFfi) =
        client.grantBotDesktop(botId, name, host.hostId, host.name)
    override suspend fun watchHosts() = client.watchHosts()
    override suspend fun stopWatchingHosts() = client.stopWatchingHosts()
    override suspend fun connect(hostId: String) = client.connect(hostId)
    override suspend fun disconnect() = client.disconnect()
    override suspend fun retry() = client.retry()
    override suspend fun nudge() = client.nudge()
    override fun connectionState() = client.connectionState()
    override fun sessions() = client.sessions()
    override suspend fun forgetHost(hostId: String) = client.forgetHost(hostId)
    override suspend fun repairHost(hostId: String) = client.repairHost(hostId)
    override suspend fun attachSession(sessionId: String) = client.attachSession(sessionId)
    override suspend fun detachSession(sessionId: String) = client.detachSession(sessionId)
    override suspend fun setSessionForeground(sessionId: String, foreground: Boolean) =
        client.setSessionForeground(sessionId, foreground)
    override suspend fun loadOlderMessages(sessionId: String) = client.loadOlderMessages(sessionId)
    override suspend fun sessionActivityPage(sessionId: String, after: ULong) = client.sessionActivityPage(sessionId, after)
    override suspend fun sessionActivityPreview(sessionId: String, through: ULong) = client.sessionActivityPreview(sessionId, through)
    override suspend fun fetchImage(sessionId: String, imageRef: String) = client.fetchImage(sessionId, imageRef)
    override suspend fun fetchImageVariant(sessionId: String, imageRef: String, thumbnail: Boolean) =
        client.fetchImageVariant(sessionId, imageRef, thumbnail)
    override suspend fun sendPrompt(
        sessionId: String,
        text: String,
        images: List<com.lingxi.code.bindings.android.RemotePromptImageFfi>,
    ) = client.sendPrompt(sessionId, text, images)
    override suspend fun retryPrompt(sessionId: String, promptId: String) = client.retryPrompt(sessionId, promptId)
    override suspend fun dismissPrompt(sessionId: String, promptId: String) = client.dismissPrompt(sessionId, promptId)
    override suspend fun botVoice(sessionId: String, commandJson: String) = client.botVoice(sessionId, commandJson)
    override suspend fun submitVoice(sessionId: String, text: String) = client.submitVoice(sessionId, text)
    override suspend fun voiceResult(sessionId: String, turnId: ULong) = client.voiceResult(sessionId, turnId)
    override suspend fun cancelVoice(sessionId: String, turnId: ULong) = client.cancelVoice(sessionId, turnId)
    override suspend fun cancelTurn(sessionId: String) = client.cancelTurn(sessionId)
    override suspend fun respondPermission(sessionId: String, requestId: ULong, allow: Boolean) =
        client.respondPermission(sessionId, requestId, allow)
    override suspend fun answerQuestion(sessionId: String, requestId: ULong, answers: Map<String, String>) =
        client.answerQuestion(sessionId, requestId, answers)
    override suspend fun cancelQuestion(sessionId: String, requestId: ULong) = client.cancelQuestion(sessionId, requestId)
    override suspend fun setModel(sessionId: String, model: String) = client.setModel(sessionId, model)
    override suspend fun setReasoning(sessionId: String, selection: ReasoningSelectionDto) =
        client.setReasoning(sessionId, selection)
    override suspend fun setPermissionMode(
        sessionId: String,
        mode: com.lingxi.code.bindings.android.RemotePermissionModeFfi,
    ) = client.setPermissionMode(sessionId, mode)
    override suspend fun listApps() = client.listApps()
    override suspend fun openApp(appId: String) = client.openApp(appId)
    override suspend fun listModels() = client.listModels()
    override fun setBotsListener(listener: AndroidRemoteBotsListener?) = client.setBotsListener(listener)
    override suspend fun activateBotThreads(botId: String) = client.activateBotThreads(botId)
    override fun deactivateBotThreads(botId: String) = client.deactivateBotThreads(botId)
    override suspend fun createBotThread(botId: String) = client.createBotThread(botId)
    override suspend fun createBotThreadInFolder(botId: String, workspaceId: String) =
        client.createBotThreadInFolder(botId, workspaceId)
    override suspend fun botRoutines(botId: String) = client.botRoutines(botId)
    override suspend fun setBotRoutineWorkspace(botId: String, routine: RemoteBotRoutineFfi, workspaceId: String?) =
        client.setBotRoutineWorkspace(botId, routine.routineId, routine.workspaceId, workspaceId)

    override suspend fun botWorkspaces(botId: String, action: BotFolderAction): RemoteBotWorkspacesFfi = when (action) {
        BotFolderAction.Load -> client.botWorkspaces(botId)
        is BotFolderAction.Add -> client.addBotWorkspace(botId, action.path, action.mode)
        is BotFolderAction.Change -> client.setBotWorkspaceMode(botId, action.id, action.mode)
        is BotFolderAction.Remove -> client.removeBotWorkspace(botId, action.id)
        is BotFolderAction.Decide -> client.decideBotWorkspaceRequest(botId, action.id, action.decision)
    }
    override fun botOfThread(sessionId: String) = client.botOfThread(sessionId)
    override fun promptOriginBotName(sessionId: String, turnId: ULong) = client.promptOriginBotName(sessionId, turnId)
    override suspend fun close() {
        client.disconnect()
        client.stopWatchingHosts()
        client.close()
    }
}
