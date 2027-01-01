package com.lingxi.code.push

import android.app.Application
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreSettings
import com.google.firebase.firestore.MemoryCacheSettings
import android.content.Context
import android.os.Build
import android.util.AtomicFile
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import coil3.ImageLoader
import coil3.SingletonImageLoader
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.installations.FirebaseInstallations
import com.lingxi.code.BuildConfig
import com.lingxi.code.account.AccountTokens
import com.lingxi.code.conversation.ChatThumbnailInterceptor
import com.lingxi.code.settings.NotificationPrefsStore
import com.lingxi.code.settings.disabledInboxKinds
import com.lingxi.code.teams.VisualizationBundleCache
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.SecureRandom
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit

class LingxiApplication : Application(), SingletonImageLoader.Factory {
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        // A plain foreground/background transition is not a low-memory warning.
        if (level != android.content.ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) VisualizationBundleCache.shared.clear()
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onLowMemory() {
        super.onLowMemory()
        VisualizationBundleCache.shared.clear()
    }

    override fun newImageLoader(context: Context): ImageLoader = ImageLoader.Builder(context)
        .components { add(ChatThumbnailInterceptor()) }
        .build()

    override fun onCreate() {
        super.onCreate()
        com.lingxi.code.safety.SharingConsent.initialize(this)
        com.lingxi.code.bindings.android.configureAndroidLocalApps(com.lingxi.code.distribution.localApps)
        com.lingxi.code.bindings.android.installPersonalBotResourceHost(com.lingxi.code.bots.BotResourceHost(this))
        com.lingxi.code.diagnostics.CrashReporting.initialize()
        val firestore = com.google.firebase.firestore.FirebaseFirestore.getInstance()
        firestore.firestoreSettings = com.google.firebase.firestore.FirebaseFirestoreSettings.Builder(firestore.firestoreSettings)
            .setLocalCacheSettings(com.google.firebase.firestore.PersistentCacheSettings.newBuilder().setSizeBytes(16L * 1024 * 1024).build())
            .build()
        AccountFirestoreCache.install(firestore, FirebaseAuth.getInstance())
        FirebaseAuth.getInstance().addAuthStateListener { VisualizationBundleCache.shared.clear() }
        PushRegistration.initialize(this)
    }
}

/** Installation scoped, excluded from Android Auto Backup (no hardware IDs). */
internal data class PushIdentity(
    val id: String, val secret: String, val revision: Long = 0, val mayBeBound: Boolean = false,
    val registrationId: String? = null,
    val initialized: Boolean = false,
)

object PushRegistration {
    // The installation endpoint belongs exclusively to this Firebase project.
    internal val supported: Boolean
        get() = com.google.firebase.FirebaseApp.getInstance().options.projectId == "lingxi-5e4b2"
    private const val WORK = "lingxi-push-registration"
    private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
    private val lock = Any()
    private var listener: FirebaseAuth.AuthStateListener? = null

    fun initialize(context: Context) {
        if (listener != null) return
        var observedSignedInOwner = false
        listener = FirebaseAuth.AuthStateListener { auth ->
            val uid = auth.currentUser?.uid
            if ((uid != null || observedSignedInOwner) &&
                com.lingxi.code.inbox.NotificationLaunch.changeDeliveryOwner(context, uid)) {
                PushNotifications.clear(context)
                com.lingxi.code.inbox.AssistantInboxAlerts.clear(context)
            }
            if (uid != null) observedSignedInOwner = true
            enqueue(context)
        }.also { FirebaseAuth.getInstance().addAuthStateListener(it) }
        if (!supported) return
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            "$WORK-heartbeat", ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<PushRegistrationWorker>(7, TimeUnit.DAYS)
                .setConstraints(network).build(),
        )
    }

    fun enqueue(context: Context) {
        if (!supported) return
        try {
            synchronized(lock) {
                val identity = read(context).let { it.copy(revision = it.revision + 1) }
                write(context, identity)
                WorkManager.getInstance(context).enqueueUniqueWork(
                    WORK, ExistingWorkPolicy.REPLACE,
                    OneTimeWorkRequestBuilder<PushRegistrationWorker>()
                        .setInputData(workDataOf("revision" to identity.revision))
                        .setConstraints(network).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build(),
                )
            }
        } catch (_: Exception) {
            // FCM maintenance must not crash login/settings if private storage
            // is unavailable. Never log a JSON parse error containing secrets.
            Log.w("LingxiPush", "Unable to persist or schedule push registration")
        }
    }

    internal fun identity(context: Context): PushIdentity = synchronized(lock) { read(context) }

    fun registered(context: Context, fid: String) {
        try {
            synchronized(lock) {
                val current = read(context)
                // Manual register() also fires onRegistered. Avoid a register/upload
                // feedback loop for the same FID; foreground/weekly work renews leases.
                if (current.registrationId != fid) {
                    write(context, current.copy(registrationId = fid))
                    enqueue(context)
                }
            }
        } catch (_: Exception) {
            Log.w("LingxiPush", "Unable to persist FCM registration update")
        }
    }

    internal fun markBound(context: Context, expected: PushIdentity, bound: Boolean): Boolean = synchronized(lock) {
        val current = read(context)
        if (current.id != expected.id || current.revision != expected.revision) return@synchronized false
        val next = current.copy(mayBeBound = bound, initialized = current.initialized || bound)
        if (next != current) write(context, next)
        true
    }

    private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "push-installation.json"))
    private fun read(context: Context): PushIdentity {
        val file = file(context)
        if (!file.baseFile.exists()) {
            val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val identity = PushIdentity(UUID.randomUUID().toString(), bytes.joinToString("") { "%02x".format(it) })
            write(context, identity)
            return identity
        }
        // Do not silently reset a corrupt identity: that would orphan a binding.
        val json = JSONObject(file.openRead().bufferedReader().use { it.readText() })
        return PushIdentity(json.getString("id"), json.getString("secret"), json.getLong("revision"), json.getBoolean("mayBeBound"),
            json.optString("registrationId").takeIf(String::isNotEmpty),
            json.getBoolean("initialized"))
    }
    private fun write(context: Context, value: PushIdentity) {
        val file = file(context)
        val stream = file.startWrite()
        try {
            stream.write(JSONObject().put("id", value.id).put("secret", value.secret)
                .put("revision", value.revision).put("mayBeBound", value.mayBeBound)
                .put("initialized", value.initialized)
                .put("registrationId", value.registrationId).toString().toByteArray())
            file.finishWrite(stream)
        } catch (error: Exception) { file.failWrite(stream); throw error }
    }
}

class PushRegistrationWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        if (!PushRegistration.supported) return Result.success()
        val requestedRevision = inputData.getLong("revision", -1)
        if (requestedRevision == -1L) {
            PushRegistration.enqueue(applicationContext)
            return Result.success()
        }
        return try {
            val identity = PushRegistration.identity(applicationContext)
            if (identity.revision != requestedRevision) return Result.success()
            val auth = FirebaseAuth.getInstance()
            val user = auth.currentUser
            if (user == null && !identity.mayBeBound) return Result.success()
            val body = JSONObject().put("installationSecret", identity.secret).put("revision", identity.revision)
            fun current(): Boolean {
                val stored = PushRegistration.identity(applicationContext)
                return auth.currentUser?.uid == user?.uid && stored.id == identity.id && stored.revision == identity.revision
            }
            val response = if (user != null) {
                FirebaseMessaging.getInstance().register().await()
                val fid = FirebaseInstallations.getInstance().id.await()
                body.put("fcmInstallationId", fid).put("platform", "android").put("appId", BuildConfig.APPLICATION_ID)
                    .put("appVersion", BuildConfig.VERSION_NAME).put("osVersion", Build.VERSION.RELEASE)
                    .put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}").put("locale", Locale.getDefault().toLanguageTag())
                val notificationPrefs = NotificationPrefsStore(applicationContext).load()
                body.put("notificationsEnabled", notificationPrefs.enabled &&
                    NotificationManagerCompat.from(applicationContext).areNotificationsEnabled())
                    .put("disabledNotificationKinds", org.json.JSONArray(notificationPrefs.disabledInboxKinds()))
                bindPushInstallation(identity.initialized, ::current,
                    token = { force -> checkNotNull(AccountTokens.token(auth, user, force)) },
                    markBound = { PushRegistration.markBound(applicationContext, identity, true) },
                ) { initialize, bearer ->
                    if (initialize) request(identity.id, "POST", JSONObject().put("installationSecret", identity.secret), bearer, "/initialize")
                    else request(identity.id, "PUT", body, bearer)
                } ?: return Result.success()
            } else {
                if (!current()) return Result.success()
                request(identity.id, "DELETE", body, null)
            }
            when {
                response.successful -> {
                    if (user == null && current()) PushRegistration.markBound(applicationContext, identity, false)
                    Result.success()
                }
                response.status == 401 || response.status == 429 || response.status >= 500 -> Result.retry()
                else -> Result.failure()
            }
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { Result.retry() }
    }

    private suspend fun request(id: String, method: String, body: JSONObject, bearer: String?, suffix: String = ""): PushResponse = withContext(Dispatchers.IO) {
        val connection = URL("https://us-central1-lingxi-5e4b2.cloudfunctions.net/pushApi/v1/push/installations/$id$suffix")
            .openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15_000
            connection.readTimeout = 15_000
            connection.setRequestProperty("Content-Type", "application/json")
            bearer?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toString().toByteArray()) }
            PushResponse.from(connection.responseCode, connection.errorStream)
        } finally { connection.disconnect() }
    }
}

/** Main-thread only. One transport probe serves every reader of this database. */
internal class FirestoreRecovery(private val scope: CoroutineScope) {
    private class Waiter(val waiting: () -> Boolean, val deadline: Long)
    private val readers = mutableMapOf<Any, Waiter>()
    private var job: Job? = null
    private var attempt = 0L

    fun request(key: Any, waiting: () -> Boolean, reachable: suspend () -> Boolean, restart: () -> Boolean) {
        // A late arrival gets its own retry budget, even near the end of a previous outage.
        readers[key] = Waiter(waiting, attempt + 122)
        if (job?.isActive == true) return
        job = scope.launch {
            try {
                while (readers.isNotEmpty()) {
                    val seconds = when {
                        attempt < 3 -> 2L
                        attempt < 6 -> 3L
                        attempt < 10 -> 4L
                        attempt < 20 -> 5L
                        else -> 8L
                    }
                    delay(seconds * 1000)
                    readers.values.removeAll { !it.waiting() }
                    if (readers.isEmpty()) break
                    val online = reachable()
                    if (!isActive) break
                    // A reader may leave, or another team may join, during the HTTP check.
                    if (online && readers.values.any { it.waiting() } && restart()) break
                    attempt++
                    readers.values.removeAll { it.deadline <= attempt }
                }
            } finally {
                // Retirement may have already started a new recovery for the next account.
                if (job === coroutineContext[Job]) clear()
            }
        }
    }

    fun cancel() {
        job?.cancel()
        clear()
    }

    private fun clear() {
        job = null
        readers.clear()
        attempt = 0
    }
}

// The default Firestore database is a shared read projection. HTTP intent
// journals live elsewhere. Never unlink SQLite files or reset live SDK clients.
internal class AccountFirestoreCache private constructor(
    private val auth: FirebaseAuth,
    initial: FirebaseFirestore,
) {
    private val app = initial.app
    private val prefs = app.applicationContext.getSharedPreferences("firestore-owner-" + app.persistenceKey, Context.MODE_PRIVATE)
    // Independent fallback if SharedPreferences cannot commit (for example
    // after an interrupted replacement of its XML file).
    private val retryFence = java.io.File(app.applicationContext.noBackupFilesDir,
        "firestore-retry-" + app.persistenceKey)
    @Volatile private var current = initial
    @Volatile var clearing = false
        private set
    private class Reader(val detach: (Any) -> Unit, val restart: (Any) -> Unit)
    private val readers = java.util.WeakHashMap<Any, Reader>()
    private var owner = auth.currentUser?.uid.orEmpty()
    private val settings = initial.firestoreSettings
    private val recovery = FirestoreRecovery(CoroutineScope(Dispatchers.Main.immediate))
    private var lastRestart: Long? = null
    private var deletionRequired = false
    private var retryDeletion = false

    companion object {
        private val clients = java.util.Collections.synchronizedMap(java.util.WeakHashMap<FirebaseFirestore, AccountFirestoreCache>())
        fun install(db: FirebaseFirestore, auth: FirebaseAuth) = AccountFirestoreCache(auth, db).also { it.start() }
        fun resolve(db: FirebaseFirestore) = clients[db]?.current ?: db
        fun signedOut(db: FirebaseFirestore) { clients[db]?.accountChanged() }
        fun recover(db: FirebaseFirestore, key: Any, waiting: () -> Boolean) {
            clients[db]?.recover(key, waiting)
        }
        fun revoke(db: FirebaseFirestore, uid: String) {
            val cache = clients[db] ?: return
            if (uid == cache.owner && uid.isNotEmpty()) cache.purge()
        }
        fun <T : Any> observe(db: FirebaseFirestore, reader: T, detach: (T) -> Unit, restart: (T) -> Unit) {
            val cache = clients[db] ?: return
            @Suppress("UNCHECKED_CAST")
            synchronized(cache.readers) { cache.readers[reader] = Reader({ detach(it as T) }, { restart(it as T) }) }
        }
    }

    private fun start() {
        AccountTokens.onFirestoreStart(auth)
        clients[current] = this
        if (retryFence.exists() || prefs.getBoolean("pending", false) || prefs.getString("uid", null) != owner) {
            // Installation precedes the first read. Isolate the initial client
            // in memory instead of constructing another Auth listener while
            // the restored user's token may still be refreshing.
            clearing = true
            markForDeletion()
            current.firestoreSettings = FirebaseFirestoreSettings.Builder(settings)
                .setLocalCacheSettings(MemoryCacheSettings.newBuilder().build()).build()
            // Enqueue deletion before any reader can start the client. Never
            // delay cleanup on a token or network response.
            current.clearPersistence().addOnCompleteListener { result ->
                AccountTokens.afterStartup(auth) {
                    accountChanged()
                    finishRetirement(result.isSuccessful)
                }
            }
        }
        auth.addAuthStateListener { accountChanged() }
    }

    fun accountChanged() {
        val next = auth.currentUser?.uid.orEmpty()
        if (owner == next) return
        val previous = owner
        owner = next
        if (previous.isNotEmpty() || clearing || retryDeletion || prefs.getBoolean("pending", false)) purge()
        else if (!prefs.edit().putString("uid", next).commit()) purge()
    }

    private fun recover(key: Any, waiting: () -> Boolean) {
        if (clearing || retryDeletion) return
        val db = current
        val host = settings.host
        val endpoint = when {
            settings.isSslEnabled && host in setOf("firestore.googleapis.com", "firestore.googleapis.com:443") ->
                URL("https://firestore.googleapis.com/")
            BuildConfig.DEBUG && !settings.isSslEnabled && host.startsWith("127.0.0.1:") &&
                host.substringAfter(':').toIntOrNull() in 1..65535 -> URL("http://$host/")
            else -> return
        }
        // No token, user data or redirects. A reachable endpoint only restarts
        // the SDK transport; membership still requires an authorized snapshot.
        recovery.request(key, waiting, reachable = {
            withContext(Dispatchers.IO) {
                try {
                    val connection = endpoint.openConnection() as HttpURLConnection
                    try {
                        connection.instanceFollowRedirects = false
                        connection.useCaches = false
                        connection.requestMethod = "HEAD"
                        connection.connectTimeout = 2000
                        connection.readTimeout = 2000
                        connection.responseCode in setOf(200, 404)
                    } finally { connection.disconnect() }
                } catch (_: java.io.IOException) { false }
            }
        }) {
            if (db !== current || clearing || auth.currentUser?.uid != owner) return@request true
            val now = android.os.SystemClock.elapsedRealtime()
            if (lastRestart?.let { now - it < 10_000 } == true) return@request false
            lastRestart = now
            // Toggling network does not cancel a stalled HTTP/2 handshake.
            // Reopen the same store, unless revocation wins during termination.
            restartTransport()
            true
        }
    }

    private fun replace(memory: Boolean) {
        current = FirebaseFirestore.getInstance(app).also { fresh ->
            fresh.firestoreSettings = if (memory) FirebaseFirestoreSettings.Builder(settings)
                .setLocalCacheSettings(MemoryCacheSettings.newBuilder().build()).build() else settings
            clients[fresh] = this
        }
    }

    // Mark before retiring the database. On interruption, the next launch
    // must rotate again before a listener can read the old disk store.
    internal fun restartTransport() {
        if (!clearing && !retryDeletion && owner == auth.currentUser?.uid) retire(delete = false)
    }

    private fun purge() = retire(delete = true)

    private fun markForDeletion() {
        deletionRequired = true
        if (!prefs.edit().remove("uid").putBoolean("pending", true).commit()) {
            try {
                retryFence.createNewFile()
            } catch (failure: java.io.IOException) {
                Log.w("FirestoreCache", "Failed to persist cache cleanup fence", failure)
            }
        }
    }

    private fun retire(delete: Boolean) {
        recovery.cancel()
        val replacingMemory = clearing
        clearing = true
        if (delete) markForDeletion()
        val retiring = current
        // Unsubscribe before closing the transport so the server can retire
        // its watch targets. Invalidate callbacks before a late result arrives.
        val active = synchronized(readers) { readers.map { it.key to it.value } }
        active.forEach { (reader, hooks) -> hooks.detach(reader) }
        val stopped = retiring.terminate()
        replace(memory = true)
        // A new login during deletion also needs a fresh temporary cache.
        // Only the original disk owner's completion may restore persistence.
        if (replacingMemory) return
        stopped.addOnCompleteListener { result ->
            // Decide and finish on the main thread in one turn. A sign-out
            // during a transport restart upgrades it to a mandatory purge.
            accountChanged()
            when {
                !result.isSuccessful -> finishRetirement(false)
                deletionRequired -> retiring.clearPersistence().addOnCompleteListener {
                    finishRetirement(it.isSuccessful)
                }
                else -> finishRetirement(true)
            }
        }
    }

    private fun finishRetirement(success: Boolean) {
        val safe = success && (!deletionRequired ||
            prefs.edit().putString("uid", owner).putBoolean("pending", false).commit())
        retryDeletion = !safe
        deletionRequired = false
        if (safe) {
            if (retryFence.exists() && !retryFence.delete()) {
                Log.w("FirestoreCache", "Retrying cleanup on next launch")
            }
            current.terminate()
            replace(memory = false)
        } else {
            Log.w("FirestoreCache", "Cache unavailable; keeping memory-only mode until retry")
        }
        val callbacks = synchronized(readers) { readers.map { it.key to it.value } }
        clearing = false
        callbacks.forEach { (reader, hooks) -> hooks.restart(reader) }
    }
}
