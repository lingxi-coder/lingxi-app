package com.lingxi.code.teams

import android.content.Context
import android.util.Base64
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.lingxi.code.R
import java.nio.ByteBuffer
import java.util.Locale
import kotlin.random.Random
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal data class TeamVisualizationReference(val page: String, val version: String, val title: String, val bindings: Map<String, String>) {
    companion object {
        fun parse(value: JSONObject?, id: String): TeamVisualizationReference? {
            if (value == null || !id.startsWith("viz_")) return null
            val ref = value.optJSONObject("reference")?.let(DatasetResourceRef::parse) as? DatasetResourceRef.PageVersion ?: return null
            if (ref.page != id) return null
            val title = value.optString("title").trim().takeIf { it.isNotEmpty() && it.length <= 80 } ?: return null
            val items = value.optJSONArray("bindings") ?: return null
            if (items.length() > 4) return null
            val bindings = linkedMapOf<String, String>()
            for (index in 0 until items.length()) {
                val item = items.optJSONObject(index) ?: return null
                val alias = item.optString("alias")
                val mode = item.optString("mode")
                if (!alias.matches(Regex("[A-Za-z0-9_-]{1,64}")) || mode !in setOf("pinned", "live", "edit") || alias in bindings) return null
                bindings[alias] = mode
            }
            return TeamVisualizationReference(ref.page, ref.version, title, bindings)
        }
    }
}

private const val surfaceOrigin = "https://team-visualization.invalid"
private const val bridgeName = "teamVisualization"
private const val surfacePath = "team-visualization.html"
private val terminalVisualizationErrors = setOf(
    "DATA_ACCESS_REQUIRED", "STALE_MEMBERSHIP", "STALE_CHANNEL_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED",
    "DATA_NOT_FOUND", "LIVE_GRANT_CHANGED", "LIVE_DATASET", "NOT_LIVE_DATASET", "CONVERSATION_REQUIRED", "MEMBERSHIP_REQUIRED",
)

internal fun terminalVisualizationFailure(code: String?) = code in terminalVisualizationErrors

internal fun objectOf(vararg entries: Pair<String, Any?>): JSONObject = JSONObject().also { json ->
    entries.forEach { (key, value) -> if (value != null) json.put(key, value) }
}

internal fun surfacePacket(type: String, data: Any? = null): JSONObject = objectOf("type" to type, "value" to data)

internal fun surfaceLoad(bundle: JSONObject, dark: Boolean, aliases: Collection<String> = emptyList(), state: Any? = null,
    expanded: Boolean = false) =
    objectOf("bundle" to bundle, "aliases" to org.json.JSONArray(aliases), "locale" to Locale.getDefault().toLanguageTag(),
        "theme" to objectOf("mode" to if (dark) "dark" else "light", "tokens" to JSONObject()), "state" to state,
        "expanded" to expanded)

internal fun visualizationFirstFrameTimeout(bundle: JSONObject): Long {
    val assets = bundle.getJSONObject("assets")
    val size = bundle.getString("html").length.toLong() +
        assets.keys().asSequence().sumOf { assets.getJSONObject(it).getString("data").length.toLong() }
    return if (size > TeamVisualizationTransfer.partBytes) 50_000L else 10_000L
}

/** Main-thread lifetime of exactly one WebView, including the ready handshake and first paint. */
internal class VisualizationSurfaceLifetime(private val failure: () -> Unit) {
    private var deadline: Job? = null
    var initialization: Job? = null
    var closed = false
        private set
    var rendererGone = false
        private set

    fun start(scope: CoroutineScope, timeout: Long) {
        deadline = scope.launch { delay(timeout); fail() }
    }

    fun rendered() {
        deadline?.cancel()
        deadline = null
    }

    fun close() {
        closed = true
        rendered()
        initialization?.cancel()
        initialization = null
    }

    fun fail(gone: Boolean = false) {
        if (gone) rendererGone = true
        if (closed) return
        close()
        failure()
    }
}

/** The packaged shell is immutable for this app process. No card data or views are shared. */
internal class VisualizationTemplate {
    private val lock = Mutex()
    @Volatile var markup: String? = null
        private set

    suspend fun load(read: () -> String): String = markup ?: withContext(Dispatchers.IO) {
        lock.withLock { markup ?: read().also { markup = it } }
    }
}

private val surfaceTemplate = VisualizationTemplate()

private fun webView(context: Context, lifetime: VisualizationSurfaceLifetime) = WebView(context).apply {
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = false
    settings.allowFileAccess = false
    settings.allowContentAccess = false
    settings.blockNetworkLoads = true
    settings.javaScriptCanOpenWindowsAutomatically = false
    settings.setSupportMultipleWindows(false)
    webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            lifetime.fail(gone = true)
            return true
        }
    }
    setBackgroundColor(android.graphics.Color.TRANSPARENT)
}

@Composable
internal fun TeamVisualizationSurface(load: JSONObject, height: Int, connected: ((JSONObject) -> Unit) -> Unit, handle: (JSONObject) -> Unit) {
    val currentHandle by rememberUpdatedState(handle)
    val currentConnect by rememberUpdatedState(connected)
    val scope = rememberCoroutineScope()
    val lifetime = remember {
        VisualizationSurfaceLifetime { currentHandle(objectOf("type" to "error", "code" to "VISUALIZATION_SCRIPT_FAILED")) }
    }
    DisposableEffect(lifetime) {
        lifetime.start(scope, visualizationFirstFrameTimeout(load.getJSONObject("bundle")))
        onDispose { lifetime.close() }
    }
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        LaunchedEffect(lifetime) { lifetime.fail() }
        return
    }
    val app = LocalContext.current.applicationContext
    var template by remember { mutableStateOf(surfaceTemplate.markup) }
    LaunchedEffect(app) {
        try {
            template = surfaceTemplate.load { app.assets.open(surfacePath).bufferedReader().use { it.readText() } }
        } catch (_: java.io.IOException) {
            lifetime.fail()
        }
    }
    val html = template ?: return
    AndroidView(
        modifier = Modifier.fillMaxWidth().height(height.dp),
        factory = { context ->
            webView(context, lifetime).apply {
                var ready = false
                WebViewCompat.addWebMessageListener(this, bridgeName, setOf(surfaceOrigin)) { _, message, origin, mainFrame, reply ->
                    if (lifetime.closed || !mainFrame || origin.toString().trimEnd('/') != surfaceOrigin) return@addWebMessageListener
                    val input = message.data.orEmpty()
                    if (input.length > 131_072) return@addWebMessageListener
                    val frame = runCatching { JSONObject(input) }.getOrNull() ?: return@addWebMessageListener
                    if (!ready && frame.optString("type") == "ready") {
                        ready = true
                        lifetime.initialization = scope.launch {
                            try {
                                sendInitialization(reply, load) { currentConnect { if (!lifetime.closed) send(reply, it) } }
                            } catch (error: CancellationException) { throw error }
                            catch (_: Exception) { lifetime.fail() }
                        }
                    } else if (ready) {
                        when (frame.optString("type")) {
                            "rendered" -> lifetime.rendered()
                            "error" -> lifetime.fail()
                            else -> currentHandle(frame)
                        }
                    }
                }
                loadDataWithBaseURL("$surfaceOrigin/$surfacePath", html, "text/html", "utf-8", null)
            }
        },
        onRelease = { view ->
            lifetime.close()
            if (!lifetime.rendererGone) {
                WebViewCompat.removeWebMessageListener(view, bridgeName)
                view.stopLoading()
            }
            view.destroy()
        },
    )
}

/** Consume each chunk before returning. The same bounded buffer is used for the next chunk. */
internal suspend fun streamVisualizationText(text: String, consume: suspend (ByteArray, Int) -> Unit) =
    withContext(Dispatchers.Default) {
        if (text.isEmpty()) return@withContext
        val encoder = VisualizationTextEncoder(text, Charsets.UTF_8)
        val output = ByteBuffer.allocate(minOf(text.length.toLong() * 3, 256 * 1024L).toInt())
        while (encoder.hasMore) {
            ensureActive()
            output.clear()
            encoder.encodeNext(output)
            consume(output.array(), output.position())
        }
    }

private suspend fun sendInitialization(reply: JavaScriptReplyProxy, load: JSONObject, connect: () -> Unit) {
    val bundle = load.getJSONObject("bundle")
    val assets = bundle.getJSONObject("assets")
    val manifest = JSONObject()
    for (key in assets.keys()) manifest.put(key, objectOf("mime" to assets.getJSONObject(key).getString("mime")))
    val metadata = JSONObject()
    for (key in load.keys()) if (key != "bundle") metadata.put(key, load.get(key))
    metadata.put("bundle", objectOf("title" to bundle.getString("title"), "assets" to manifest))
    reply.postMessage(surfacePacket("initializeStart", metadata).toString())
    suspend fun sendText(asset: String?, text: String) {
        streamVisualizationText(text) { bytes, size ->
            val data = Base64.encodeToString(bytes, 0, size, Base64.NO_WRAP)
            val packet = surfacePacket("initializePart", objectOf("asset" to asset, "data" to data)).toString()
            withContext(Dispatchers.Main) { reply.postMessage(packet) }
        }
    }
    sendText(null, bundle.getString("html"))
    for (key in assets.keys()) sendText(key, assets.getJSONObject(key).getString("data"))
    connect()
    reply.postMessage(surfacePacket("initializeEnd").toString())
}

private fun send(reply: JavaScriptReplyProxy, packet: JSONObject) {
    runCatching { reply.postMessage(packet.toString()) }
}

private data class PendingCardSave(val dataset: String, val edit: CardEdit, val save: CardSave, val reply: CompletableDeferred<JSONObject>,
    val conflict: Boolean = false)
private fun pageChanged(previous: JSONObject, fresh: JSONObject, value: Any): Boolean {
    if (previous.optString("access") != fresh.optString("access")
        || previous.optBoolean("canInsert") != fresh.optBoolean("canInsert")
        || previous.opt("partitions")?.toString() != fresh.opt("partitions")?.toString()
        || previous.optLong("schemaVersion") != fresh.optLong("schemaVersion")) return true
    val oldVersion = previous.stringOrNull("pageVersion")
    val newVersion = fresh.stringOrNull("pageVersion")
    return if (oldVersion != null && newVersion != null) oldVersion != newVersion
    else previous.get("data").toString() != value.toString()
}

/** Confined to the UI dispatcher. Only a confirmed write can outlive its viewer. */
internal class VisualizationEditGate {
    private var owner: Job? = null
    private var writing = false

    fun retire() {
        if (writing) return
        val previous = owner
        owner = null
        previous?.cancel()
    }

    suspend fun <T> edit(block: suspend VisualizationEditGate.() -> T): T {
        if (owner != null) throw TeamMessageFailure("DATA_BUSY")
        val job = currentCoroutineContext()[Job]!!
        owner = job
        try {
            return block()
        } finally {
            if (owner === job) owner = null
        }
    }

    suspend fun <T> confirmed(write: suspend () -> T): T {
        currentCoroutineContext().ensureActive()
        writing = true
        try {
            return write()
        } finally {
            writing = false
        }
    }
}

internal class VisualizationWatchSubscription(val guestId: Long) {
    var snapshot: JSONObject? = null
    var task: Job? = null
    val ready = CompletableDeferred<Unit>()

    suspend fun current(isCurrent: () -> Boolean): JSONObject {
        ready.await()
        if (!isCurrent()) throw TeamMessageFailure("DATA_CANCELLED")
        return snapshot ?: throw TeamMessageFailure("DATA_CANCELLED")
    }

    fun cancel() {
        task?.cancel()
        snapshot = null
        // Only this subscription ended. Return a terminal result to the
        // mounted guest even when it was waiting for the first snapshot.
        ready.completeExceptionally(TeamMessageFailure("DATA_CANCELLED"))
    }
}

@Composable
internal fun TeamVisualizationCard(reference: TeamVisualizationReference, identity: VisualizationBundleKey, model: TeamMessagingModel,
    online: Boolean, destinations: List<TeamMessageConversation>, person: (String) -> String) {
    val conversation = identity.conversation
    val dark = isSystemInDarkTheme()
    val coroutines = rememberCoroutineScope()
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    val foreground = lifecycleState.isAtLeast(Lifecycle.State.RESUMED)
    var opened by remember(reference) { mutableStateOf<JSONObject?>(null) }
    var visible by remember(reference) { mutableStateOf(false) }
    var height by remember(reference) { mutableIntStateOf(44) }
    var attempt by remember(reference) { mutableIntStateOf(0) }
    var failed by remember(reference) { mutableStateOf(false) }
    var previouslyAuthorized by remember(identity, model) { mutableStateOf(false) }
    var reconnect by remember(identity) { mutableStateOf(false) }
    var expanded by rememberSaveable(reference) { mutableStateOf(false) }
    var monitor by remember(reference) { mutableStateOf<Job?>(null) }
    var forwarding by remember(reference) { mutableStateOf(false) }
    var forwardTarget by remember(reference) { mutableStateOf<TeamMessageConversation?>(null) }
    var forwardAudience by remember(reference) { mutableStateOf<JSONObject?>(null) }
    var forwardFailed by remember(reference) { mutableStateOf(false) }
    var emit by remember(reference) { mutableStateOf<((JSONObject) -> Unit)?>(null) }
    var proposal by remember(identity) { mutableStateOf<PendingCardSave?>(null) }
    var saving by remember(identity) { mutableStateOf(false) }
    var saveFailed by remember(identity) { mutableStateOf(false) }
    val accessRevision by model.dataPermissionsRevision.collectAsState()
    var requiresApp by remember(identity) { mutableStateOf(false) }
    var readOnly by remember(identity) { mutableStateOf(false) }
    var menu by remember(identity) { mutableStateOf(false) }
    var permissions by remember(identity) { mutableStateOf(false) }
    val edits = remember(reference) { VisualizationEditGate() }
    val subscriptions = remember(reference) { mutableMapOf<String, VisualizationWatchSubscription>() }

    fun discard(code: String = "DATA_CANCELLED") {
        proposal?.reply?.completeExceptionally(TeamMessageFailure(code))
        proposal = null
        saveFailed = false
    }
    fun retire() {
        monitor?.cancel()
        monitor = null
        opened = null
        emit?.invoke(surfacePacket("suspend"))
        emit = null
        subscriptions.values.forEach(VisualizationWatchSubscription::cancel)
        subscriptions.clear()
        edits.retire()
        // A transient disconnect unmounts the guest. Keep the native draft and
        // operation scoped to this exact user, membership, message and version.
    }
    fun fail(code: String? = null, transport: Boolean = false) {
        reconnect = transport
        if (terminalVisualizationFailure(code)) {
            previouslyAuthorized = false
            discard()
            VisualizationBundleCache.shared.clear(identity)
        }
        retire()
        failed = true
    }

    suspend fun request(action: String, fields: JSONObject = JSONObject()): JSONObject =
        model.visualization(conversation, fields.put("action", action).put("message", reference.page).put("version", reference.version))
    suspend fun data(alias: String, action: String, fields: JSONObject = JSONObject(), operation: String? = null): JSONObject =
        request("data", objectOf("alias" to alias, "request" to fields.put("action", action), "operation" to operation))

    fun page(response: JSONObject): Any {
        if (!com.lingxi.code.distribution.localApps && response.optBoolean("requiresLocalApp")) requiresApp = true
        return response.visualizationPage(com.lingxi.code.distribution.localApps)
    }

    suspend fun poll(alias: String, viewer: JSONObject, subscription: VisualizationWatchSubscription) {
        var retryMs = 250L
        var waitBeforeRead = true
        while (currentCoroutineContext().isActive && opened === viewer && subscriptions[alias] === subscription) {
            val last = subscription.snapshot
            val cursors = last?.optJSONArray("cursors")
            try {
                if (last != null && cursors == null && waitBeforeRead) {
                    waitBeforeRead = false
                    delay(30_000)
                }
                val started = TimeSource.Monotonic.markNow()
                val response = if (last == null || cursors == null) null else {
                    try {
                        data(alias, "changes", objectOf("cursors" to cursors, "schemaVersion" to last.getLong("schemaVersion"), "wait" to true))
                            // A new schema version falls through to a fresh read.
                            .takeUnless { it.getBoolean("changed") == false && it.getLong("schemaVersion") != last.getLong("schemaVersion") }
                    } catch (error: TeamMessageFailure) {
                        // The cursors no longer open (for example the grant changed): read again under
                        // the current grant, and end only if that read is refused too.
                        if (error.code != "DATA_BACKFILL_REQUIRED" && error.code != "INVALID_DATA_REQUEST") throw error
                        null
                    }
                }
                currentCoroutineContext().ensureActive()
                if (opened !== viewer || subscriptions[alias] !== subscription) return
                if (last != null && response?.getBoolean("changed") == false) {
                    last.put("cursors", response.getJSONArray("cursors"))
                    retryMs = 250
                    if (!response.optBoolean("hasMore") && started.elapsedNow().inWholeMilliseconds < 200) delay(200)
                    continue
                }
                val fresh = response ?: data(alias, "read", objectOf("watch" to true))
                val value = page(fresh)
                currentCoroutineContext().ensureActive()
                if (opened !== viewer || subscriptions[alias] !== subscription) return
                subscription.snapshot = fresh
                if (last == null) subscription.ready.complete(Unit)
                else if (pageChanged(last, fresh, value)) {
                    emit?.invoke(surfacePacket("data", objectOf("alias" to alias, "subscription" to subscription.guestId, "value" to value)))
                }
                retryMs = 250
                waitBeforeRead = true
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (opened !== viewer || subscriptions[alias] !== subscription) return
                val code = (error as? TeamMessageFailure)?.code
                if (error is java.io.IOException) {
                    fail(transport = true)
                    return
                }
                if (terminalVisualizationFailure(code) || code == "INVALID_DATA_REQUEST") {
                    fail(code)
                    return
                }
                delay(Random.nextLong(retryMs * 4 / 5, retryMs + 1))
                retryMs = (retryMs * 2).coerceAtMost(2_000)
            }
        }
    }

    suspend fun prepare(edit: CardEdit): CardSave {
        val response = data(edit.alias, "read", objectOf("record" to edit.record))
        return edit.prepare(response, com.lingxi.code.distribution.localApps)
    }

    // No guest message can reach submit(). The guest awaits an independent
    // native Save event, including after a failed transport or a conflict.
    suspend fun propose(action: String, alias: String, raw: JSONObject): JSONObject = edits.edit {
        val viewer = opened ?: throw TeamMessageFailure("DATA_CANCELLED")
        if (proposal != null || saving) throw TeamMessageFailure("DATA_BUSY")
        val dataset = viewer.editableDataset(alias) ?: throw TeamMessageFailure("DATA_READ_ONLY")
        val edit = CardEdit.parse(action, alias, reference.bindings[alias], raw)
        val save = prepare(edit)
        currentCoroutineContext().ensureActive()
        if (opened !== viewer) throw TeamMessageFailure("DATA_CANCELLED")
        val pending = PendingCardSave(dataset, edit, save, CompletableDeferred(),
            conflict = edit.expectedRevision != null && edit.expectedRevision != save.revision)
        readOnly = false
        saveFailed = false
        proposal = pending
        pending.reply.await()
    }

    fun submit(pending: PendingCardSave) {
        if (saving || pending !== proposal || !pending.save.canSave || opened == null || !online || !foreground) return
        if (opened?.editableDataset(pending.save.alias) != pending.dataset) {
            discard("DATA_READ_ONLY")
            readOnly = true
            return
        }
        saving = true
        saveFailed = false
        coroutines.launch {
            val save = pending.save
            try {
                val result = edits.confirmed { data(save.alias, save.action, save.request(), save.operation) }
                if (proposal === pending) {
                    proposal = null
                    pending.reply.complete(result)
                }
            } catch (cancel: CancellationException) { throw cancel }
            catch (error: Exception) {
                if (proposal !== pending) return@launch
                val code = (error as? TeamMessageFailure)?.code
                when {
                    terminalVisualizationFailure(code) -> fail(code)
                    code == "DATA_CONFLICT" && save.record != null -> {
                        try {
                            val refreshed = prepare(pending.edit).rebase(save)
                            if (proposal === pending) proposal = PendingCardSave(pending.dataset, pending.edit, refreshed, pending.reply, conflict = true)
                        } catch (cancel: CancellationException) { throw cancel }
                        catch (failure: Exception) {
                            val reason = (failure as? TeamMessageFailure)?.code
                            if (terminalVisualizationFailure(reason)) fail(reason)
                            else if (reason == "DATA_READ_ONLY") { discard(reason); readOnly = true }
                            else saveFailed = true
                        }
                    }
                    code == "DATA_READ_ONLY" || code == "INVALID_DATA_REQUEST" || code == "DATA_SHARE_CHANGED" -> {
                        discard(code)
                        readOnly = true
                    }
                    else -> saveFailed = true
                }
            } finally { saving = false }
        }
    }

    suspend fun handle(packet: JSONObject): Any {
        val viewer = opened ?: throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        val action = packet.getString("action")
        if (action == "expand") { expanded = true; return JSONObject.NULL }
        if (action == "viewerState") return request("open").getJSONObject("state")
        if (action == "state") return request("state", objectOf("expected" to packet.getLong("expected"), "state" to packet.getJSONObject("state")))
        val alias = packet.getString("alias")
        if (alias !in reference.bindings) throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        return when (action) {
            "read" -> page(data(alias, "read", objectOf("after" to packet.stringOrNull("after"),
                "block" to packet.opt("block")?.takeUnless { it == JSONObject.NULL })))
            "watch" -> {
                val guestId = packet.getLong("subscription")
                val existing = subscriptions[alias]
                val subscription = if (existing != null && existing.guestId == guestId) existing else {
                    existing?.cancel()
                    VisualizationWatchSubscription(guestId).also {
                        subscriptions[alias] = it
                        it.task = coroutines.launch { poll(alias, viewer, it) }
                    }
                }
                page(subscription.current { opened === viewer && subscriptions[alias] === subscription })
            }
            "unwatch" -> {
                if (subscriptions[alias]?.guestId == packet.getLong("subscription")) {
                    subscriptions.remove(alias)?.cancel()
                }
                JSONObject.NULL
            }
            "patch", "insert", "form" -> propose(action, alias, packet.getJSONObject("changes"))
            else -> throw TeamMessageFailure("INVALID_DATA_REQUEST")
        }
    }

    // Lazy list prefetch may compose cards outside the viewport. Cancel only pending
    // downloads when scrolling away, keeping mounted heights and explicit retry state.
    val needed = visible || opened != null || failed
    val session = model.state.collectAsState().value
    val admitted = online || (!session.revoked && session.selected == conversation &&
        session.cache?.uid == identity.uid && model.canRecoverCard(identity))
    LaunchedEffect(accessRevision) { discard() }
    // A working Firestore connection does not imply that the data endpoint is reachable.
    LaunchedEffect(reconnect, online, visible, foreground, attempt) {
        if (reconnect && visible && foreground && (online || previouslyAuthorized && model.canRecoverCard(identity))) {
            delay(3_000)
            if (reconnect) attempt++
        }
    }
    LaunchedEffect(reference, identity, model, online, admitted, foreground, attempt, needed, accessRevision) {
        val retrying = reconnect
        retire()
        reconnect = false
        failed = false
        if (!foreground || !visible) return@LaunchedEffect
        // The HTTP service can return before Firestore. Only retry the same
        // live card, using a fresh authorized open and never a cached page.
        if (!online) {
            if (!previouslyAuthorized || !admitted) return@LaunchedEffect
            if (!retrying) {
                reconnect = true
                return@LaunchedEffect
            }
        }
        val owner = currentCoroutineContext()[Job]!!
        monitor = owner
        var detach: (() -> Unit)? = null
        try {
            val mounted = TeamVisualizationTransfer.open(identity) { fields ->
                request(fields.getString("action"), fields)
            }
            currentCoroutineContext().ensureActive()
            // A template may remain readable after its dataset grant is revoked.
            // Reauthorize a retained form before exposing it or enabling Save.
            proposal?.let { pending ->
                try {
                    prepare(pending.edit)
                } catch (failure: TeamMessageFailure) {
                    if (failure.code != "DATA_READ_ONLY") throw failure
                    discard(failure.code)
                    readOnly = true
                }
                currentCoroutineContext().ensureActive()
            }
            if (!online && !model.canRecoverCard(identity)) return@LaunchedEffect
            previouslyAuthorized = true
            opened = mounted
            detach = model.observeVisualization(conversation, reference.page, reference.version)
            while (currentCoroutineContext().isActive && opened === mounted) {
                delay(3_000)
                if (opened !== mounted) break
                try {
                    model.checkVisualization(conversation, reference.page, reference.version)
                } catch (error: TeamMessageFailure) {
                    if (terminalVisualizationFailure(error.code)) throw error
                }
            }
        } catch (error: CancellationException) { throw error }
        catch (error: Exception) {
            if (monitor === owner) fail((error as? TeamMessageFailure)?.code, transport = error is java.io.IOException)
        }
        finally {
            detach?.invoke()
            if (monitor === owner) {
                monitor = null
                retire()
            }
        }
    }
    LaunchedEffect(emit, expanded, dark) {
        emit?.invoke(surfacePacket("layout", objectOf("expanded" to expanded, "theme" to objectOf(
            "mode" to if (dark) "dark" else "light", "tokens" to JSONObject()))))
    }
    OutlinedCard(Modifier.fillMaxWidth().onVisibilityChanged(minFractionVisible = 0.01f) { visible = it }) {
        Column(Modifier.fillMaxWidth().padding(10.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(reference.title, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                if (opened != null && destinations.isNotEmpty()) TextButton(onClick = { model.moreConversations(all = true); forwarding = true }) {
                    Text(stringResource(R.string.teams_visualization_forward))
                }
                if (opened != null) TextButton(onClick = { expanded = !expanded }) {
                    Text(stringResource(if (expanded) R.string.teams_visualization_collapse else R.string.teams_visualization_expand))
                }
                if (reference.bindings.isNotEmpty()) Box {
                    IconButton(onClick = { menu = true }, modifier = Modifier.testTag("teams.visualization.more")) {
                        Icon(Icons.Outlined.MoreVert, stringResource(R.string.teams_list_item_options_fmt, reference.title))
                    }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        DropdownMenuItem(text = { Text(stringResource(R.string.teams_data_permissions)) },
                            onClick = { menu = false; permissions = true })
                    }
                }
            }
            if (failed) {
                Text(stringResource(R.string.teams_data_unavailable))
                TextButton(onClick = { attempt++ }) { Text(stringResource(R.string.teams_visualization_retry)) }
            }
            val value = opened
            if (!failed && value != null) key(value) {
                val load = remember(value) { surfaceLoad(value.getJSONObject("bundle"), dark, reference.bindings.keys, value.opt("state"), expanded) }
                TeamVisualizationSurface(load, height.coerceIn(32, if (expanded) 880 else 520), { if (opened === value) emit = it }) { packet ->
                    if (opened !== value) return@TeamVisualizationSurface
                    when (packet.optString("type")) {
                        // A guest may not reposition the native Save control while a draft is visible.
                        "height" -> if (proposal == null) height = packet.optInt("height", 44)
                        "error" -> fail()
                        "request" -> {
                            val id = packet.optLong("id", -1)
                            if (id >= 0) coroutines.launch {
                                if (opened !== value) return@launch
                                val result = try { objectOf("id" to id, "value" to handle(packet)) }
                                catch (cancel: CancellationException) { throw cancel }
                                catch (error: Exception) {
                                    val code = (error as? TeamMessageFailure)?.code ?: "DATA_UNAVAILABLE"
                                    if (code == "DATA_READ_ONLY") readOnly = true
                                    if (code == "LOCAL_APP_REQUIRED") requiresApp = true
                                    // A guest read or patch of a missing record is the guest's error, not lost access.
                                    val guestMiss = code == "DATA_NOT_FOUND" && packet.optString("action") != "watch"
                                    if (opened === value && !guestMiss && terminalVisualizationFailure(code)) {
                                        fail(code)
                                    }
                                    objectOf("id" to id, "error" to code)
                                }
                                if (opened === value) emit?.invoke(surfacePacket("result", result))
                            }
                        }
                    }
                }
            }
            if (requiresApp) Text(stringResource(R.string.teams_data_requires_app), style = MaterialTheme.typography.bodySmall)
            else if (readOnly) Text(stringResource(R.string.teams_data_unavailable), style = MaterialTheme.typography.bodySmall)
            if (foreground && value != null) proposal?.let { pending ->
                val save = pending.save
                val form = save.form
                if (form != null) {
                    TeamsSheet(
                        stringResource(if (save.record == null) R.string.teams_data_insert else R.string.teams_dataset_edit_record),
                        onDismiss = { if (!saving && proposal?.reply === pending.reply) discard() },
                    ) {
                        Text(listOfNotNull(reference.title, pending.dataset, save.alias, save.record, save.partition)
                            .distinct().joinToString(" · "), style = MaterialTheme.typography.bodySmall)
                        if (pending.conflict) Text(stringResource(R.string.teams_visualization_conflict))
                        CardFormInputs(form, enabled = !saving && !saveFailed,
                            current = save.previous.takeIf { pending.conflict }) { id, input ->
                            val active = proposal
                            if (!saving && !saveFailed && active != null && active.reply === pending.reply) {
                                proposal = active.copy(save = active.save.update(id, input))
                            }
                        }
                        if (saveFailed) Text(stringResource(R.string.teams_data_retry_save), style = MaterialTheme.typography.bodySmall)
                        TextButton(onClick = { submit(pending) }, enabled = online && !saving && save.canSave,
                            modifier = Modifier.fillMaxWidth().testTag("teams.visualization.save")) {
                            Text(stringResource(if (saving) R.string.teams_doc_saving else R.string.common_save))
                        }
                    }
                    return@let
                }
                val fields = remember(save) { save.fields() }
                Text(stringResource(if (save.record == null) R.string.teams_data_insert else R.string.teams_dataset_edit_record),
                    style = MaterialTheme.typography.titleSmall)
                Text(listOfNotNull(reference.title, pending.dataset, save.alias, save.record, save.partition).distinct().joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall)
                if (pending.conflict) Text(stringResource(R.string.teams_visualization_conflict))
                Column(Modifier.fillMaxWidth().heightIn(max = 220.dp).verticalScroll(rememberScrollState())) {
                    DataChanges(fields, save.previous)
                }
                if (saveFailed) Text(stringResource(R.string.teams_data_retry_save), style = MaterialTheme.typography.bodySmall)
                Row {
                    TextButton(onClick = { submit(pending) }, enabled = online && !saving,
                        modifier = Modifier.testTag("teams.visualization.save")) {
                        Text(stringResource(if (saving) R.string.teams_doc_saving else R.string.common_save))
                    }
                    TextButton(onClick = { if (!saving && proposal === pending) discard() }, enabled = !saving) {
                        Text(stringResource(android.R.string.cancel))
                    }
                }
            }
        }
    }
    if (permissions) DataPermissionsSheet(model, conversation, reference.title, reference.page, online) { permissions = false }
    val bundle = opened?.optJSONObject("bundle")
    if (forwarding && bundle != null) {
        val selected = forwardTarget
        val audience = forwardAudience
        if (selected != null && audience != null) {
            TeamVisualizationComposer(selected.id, model, person, audience, source = bundle,
                sourceHtmlBytes = opened?.getLong("htmlBytes"), from = conversation, close = {
                forwarding = false; forwardTarget = null; forwardAudience = null
            })
        } else {
            AlertDialog(onDismissRequest = { forwarding = false; forwardTarget = null },
                title = { Text(stringResource(R.string.teams_visualization_destination)) },
                text = { Column(Modifier.verticalScroll(rememberScrollState())) {
                    destinations.forEach { target ->
                        TextButton(onClick = { forwardFailed = false; forwardTarget = target }) { Text(target.title) }
                    }
                    if (forwardFailed) Text(stringResource(R.string.teams_data_unavailable))
                } },
                confirmButton = {})
            LaunchedEffect(selected) {
                if (selected != null) try {
                    forwardAudience = model.visualization(selected.id, objectOf("action" to "audience"), from = conversation)
                } catch (cancel: CancellationException) { throw cancel }
                catch (_: Exception) { forwardFailed = true; forwardTarget = null }
            }
        }
    }
}
