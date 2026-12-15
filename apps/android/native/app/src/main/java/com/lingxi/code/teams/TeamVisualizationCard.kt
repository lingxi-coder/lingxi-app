package com.lingxi.code.teams

import android.content.Context
import android.util.Base64
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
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
import androidx.compose.runtime.collectAsState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.lingxi.code.R
import java.util.Locale
import java.util.UUID
import kotlin.random.Random
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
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
import kotlinx.coroutines.yield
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
    "DATA_NOT_FOUND", "LIVE_GRANT_CHANGED", "LIVE_DATASET", "CONVERSATION_REQUIRED",
)

internal fun terminalVisualizationFailure(code: String?) = code in terminalVisualizationErrors

internal fun objectOf(vararg entries: Pair<String, Any?>): JSONObject = JSONObject().also { json ->
    entries.forEach { (key, value) -> if (value != null) json.put(key, value) }
}

internal fun surfacePacket(type: String, data: Any? = null): JSONObject = objectOf("type" to type, "value" to data)

internal fun surfaceLoad(bundle: JSONObject, dark: Boolean, aliases: Collection<String> = emptyList(), state: Any? = null) =
    objectOf("bundle" to bundle, "aliases" to org.json.JSONArray(aliases), "locale" to Locale.getDefault().toLanguageTag(),
        "theme" to objectOf("mode" to if (dark) "dark" else "light", "tokens" to JSONObject()), "state" to state)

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

private fun webView(context: Context) = WebView(context).apply {
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = false
    settings.allowFileAccess = false
    settings.allowContentAccess = false
    settings.blockNetworkLoads = true
    settings.javaScriptCanOpenWindowsAutomatically = false
    settings.setSupportMultipleWindows(false)
    webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
    }
    setBackgroundColor(android.graphics.Color.TRANSPARENT)
}

@Composable
internal fun TeamVisualizationSurface(load: JSONObject, height: Int, connected: ((JSONObject) -> Unit) -> Unit, handle: (JSONObject) -> Unit) {
    val currentHandle by rememberUpdatedState(handle)
    val currentConnect by rememberUpdatedState(connected)
    val scope = rememberCoroutineScope()
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        Text(stringResource(R.string.teams_data_unavailable))
        return
    }
    val app = LocalContext.current.applicationContext
    var template by remember { mutableStateOf(surfaceTemplate.markup) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(app) {
        try {
            template = surfaceTemplate.load { app.assets.open(surfacePath).bufferedReader().use { it.readText() } }
        } catch (_: java.io.IOException) {
            failed = true
        }
    }
    if (failed) Text(stringResource(R.string.teams_data_unavailable))
    val html = template ?: return
    AndroidView(
        modifier = Modifier.fillMaxWidth().height(height.dp),
        factory = { context ->
            webView(context).apply {
                var ready = false
                WebViewCompat.addWebMessageListener(this, bridgeName, setOf(surfaceOrigin)) { _, message, origin, mainFrame, reply ->
                    if (!mainFrame || origin.toString().trimEnd('/') != surfaceOrigin) return@addWebMessageListener
                    val input = message.data.orEmpty()
                    if (input.length > 131_072) return@addWebMessageListener
                    val frame = runCatching { JSONObject(input) }.getOrNull() ?: return@addWebMessageListener
                    if (!ready && frame.optString("type") == "ready") {
                        ready = true
                        scope.launch {
                            try {
                                sendInitialization(reply, load) { currentConnect { send(reply, it) } }
                            } catch (error: CancellationException) { throw error }
                            catch (_: Exception) { currentHandle(objectOf("type" to "error", "code" to "VISUALIZATION_SCRIPT_FAILED")) }
                        }
                    } else if (ready) {
                        currentHandle(frame)
                    }
                }
                loadDataWithBaseURL("$surfaceOrigin/$surfacePath", html, "text/html", "utf-8", null)
            }
        },
        onRelease = { view ->
            WebViewCompat.removeWebMessageListener(view, bridgeName)
            view.stopLoading()
            view.destroy()
        },
    )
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
        val bytes = withContext(Dispatchers.Default) { text.toByteArray() }
        val capacity = 256 * 1024
        for (start in bytes.indices step capacity) {
            val data = Base64.encodeToString(bytes, start, minOf(capacity, bytes.size - start), Base64.NO_WRAP)
            reply.postMessage(surfacePacket("initializePart", objectOf("asset" to asset, "data" to data)).toString())
            yield()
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

private data class PatchProposal(val alias: String, val record: String, val previous: JSONObject, val updates: JSONObject,
    val conflict: Boolean, val answer: CompletableDeferred<Boolean>)
private fun pageChanged(previous: JSONObject, fresh: JSONObject, value: Any): Boolean {
    if (previous.optString("access") != fresh.optString("access")
        || previous.optLong("schemaVersion") != fresh.optLong("schemaVersion")) return true
    val oldVersion = previous.stringOrNull("pageVersion")
    val newVersion = fresh.stringOrNull("pageVersion")
    return if (oldVersion != null && newVersion != null) oldVersion != newVersion
    else previous.get("data").toString() != value.toString()
}

private class WatchSubscription(val guestId: Long) {
    var snapshot: JSONObject? = null
    var task: Job? = null
    val ready = CompletableDeferred<JSONObject>()

    fun cancel() {
        task?.cancel()
        ready.cancel()
    }
}

@Composable
internal fun TeamVisualizationCard(reference: TeamVisualizationReference, conversation: String, model: TeamMessagingModel,
    online: Boolean, destinations: List<TeamMessageConversation>, person: (String) -> String) {
    val dark = isSystemInDarkTheme()
    val coroutines = rememberCoroutineScope()
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    val foreground = lifecycleState.isAtLeast(Lifecycle.State.RESUMED)
    var opened by remember(reference) { mutableStateOf<JSONObject?>(null) }
    var height by remember(reference) { mutableIntStateOf(44) }
    var attempt by remember(reference) { mutableIntStateOf(0) }
    var failed by remember(reference) { mutableStateOf(false) }
    var expanded by remember(reference) { mutableStateOf(false) }
    var forwarding by remember(reference) { mutableStateOf(false) }
    var forwardTarget by remember(reference) { mutableStateOf<TeamMessageConversation?>(null) }
    var forwardAudience by remember(reference) { mutableStateOf<JSONObject?>(null) }
    var forwardFailed by remember(reference) { mutableStateOf(false) }
    var emit by remember(reference) { mutableStateOf<((JSONObject) -> Unit)?>(null) }
    var proposal by remember(reference) { mutableStateOf<PatchProposal?>(null) }
    var submitting by remember(reference) { mutableStateOf(false) }
    val subscriptions = remember(reference) { mutableMapOf<String, WatchSubscription>() }

    fun approve(value: Boolean) {
        proposal?.answer?.complete(value)
        proposal = null
    }
    fun retire() {
        opened = null
        emit?.invoke(surfacePacket("suspend"))
        emit = null
        subscriptions.values.forEach(WatchSubscription::cancel)
        subscriptions.clear()
        approve(false)
    }

    suspend fun request(action: String, fields: JSONObject = JSONObject()): JSONObject =
        model.visualization(conversation, fields.put("action", action).put("message", reference.page).put("version", reference.version))
    suspend fun data(alias: String, action: String, fields: JSONObject = JSONObject(), operation: String? = null): JSONObject =
        request("data", objectOf("alias" to alias, "request" to fields.put("action", action), "operation" to operation))

    suspend fun poll(alias: String, viewer: JSONObject, subscription: WatchSubscription) {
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
                val value = fresh.get("data")
                currentCoroutineContext().ensureActive()
                if (opened !== viewer || subscriptions[alias] !== subscription) return
                subscription.snapshot = fresh
                if (last == null) subscription.ready.complete(fresh)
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
                if (terminalVisualizationFailure(code) || code == "INVALID_DATA_REQUEST") {
                    retire()
                    failed = true
                    return
                }
                delay(Random.nextLong(retryMs * 4 / 5, retryMs + 1))
                retryMs = (retryMs * 2).coerceAtMost(2_000)
            }
        }
    }

    suspend fun approvePatch(alias: String, raw: JSONObject): JSONObject {
        val viewer = opened ?: throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        val record = raw.getString("record")
        val changes = raw.getJSONObject("changes")
        if (reference.bindings[alias] != "edit" || submitting || changes.length() == 0) throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        submitting = true
        try {
            repeat(2) { retry ->
                val now = data(alias, "read", objectOf("record" to record))
                val row = now.getJSONObject("data").getJSONArray("records").getJSONObject(0)
                if (opened !== viewer || now.optString("access") != "edit" || row.optBoolean("archived")) throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
                val answer = CompletableDeferred<Boolean>()
                proposal = PatchProposal(alias, record, row.getJSONObject("value"), changes, retry != 0, answer)
                if (!answer.await() || opened !== viewer) throw TeamMessageFailure("DATA_CANCELLED")
                try {
                    val result = data(alias, "patch", objectOf("record" to record, "changes" to changes,
                        "schemaVersion" to now.getLong("schemaVersion"), "expectedRevision" to row.getJSONObject("reference").getLong("revision"),
                        "partition" to row.getString("partition")), UUID.randomUUID().toString())
                    return result
                } catch (error: TeamMessageFailure) {
                    if (error.code != "DATA_CONFLICT" || retry != 0) throw error
                }
            }
            throw TeamMessageFailure("DATA_CONFLICT")
        } finally { submitting = false }
    }

    suspend fun handle(packet: JSONObject): Any {
        val viewer = opened ?: throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        val action = packet.getString("action")
        if (action == "expand") { expanded = true; return JSONObject.NULL }
        if (action == "state") return request("state", objectOf("expected" to packet.getLong("expected"), "state" to packet.getJSONObject("state")))
        val alias = packet.getString("alias")
        if (alias !in reference.bindings) throw TeamMessageFailure("DATA_ACCESS_REQUIRED")
        return when (action) {
            "read" -> data(alias, "read", objectOf("after" to packet.stringOrNull("after"),
                "block" to packet.opt("block")?.takeUnless { it == JSONObject.NULL })).get("data")
            "watch" -> {
                val guestId = packet.getLong("subscription")
                val existing = subscriptions[alias]
                val subscription = if (existing != null && existing.guestId == guestId) existing else {
                    existing?.cancel()
                    WatchSubscription(guestId).also {
                        subscriptions[alias] = it
                        it.task = coroutines.launch { poll(alias, viewer, it) }
                    }
                }
                val snapshot = subscription.snapshot ?: subscription.ready.await()
                if (opened !== viewer || subscriptions[alias] !== subscription) throw TeamMessageFailure("DATA_CANCELLED")
                snapshot.get("data")
            }
            "unwatch" -> {
                if (subscriptions[alias]?.guestId == packet.getLong("subscription")) {
                    subscriptions.remove(alias)?.cancel()
                }
                JSONObject.NULL
            }
            "patch" -> approvePatch(alias, packet.getJSONObject("changes"))
            else -> throw TeamMessageFailure("INVALID_DATA_REQUEST")
        }
    }

    LaunchedEffect(reference, conversation, model, online, foreground, attempt) {
        failed = false
        if (!online || !foreground) { retire(); return@LaunchedEffect }
        var detach: (() -> Unit)? = null
        try {
            val mounted = TeamVisualizationTransfer.open { fields ->
                request(fields.getString("action"), fields)
            }
            currentCoroutineContext().ensureActive()
            opened = mounted
            detach = model.observeVisualization(conversation, reference.page, reference.version)
            while (currentCoroutineContext().isActive && opened === mounted) {
                delay(3_000)
                if (opened !== mounted) break
                try {
                    model.checkVisualization(conversation, reference.page, reference.version)
                } catch (error: TeamMessageFailure) {
                    if (terminalVisualizationFailure(error.code)) throw error
                } catch (_: java.io.IOException) {
                    // Each live binding independently retries transient transport errors.
                }
            }
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { failed = true }
        finally {
            detach?.invoke()
            retire()
        }
    }
    LaunchedEffect(expanded, dark) {
        emit?.invoke(surfacePacket("layout", objectOf("expanded" to expanded, "theme" to objectOf(
            "mode" to if (dark) "dark" else "light", "tokens" to JSONObject()))))
    }
    OutlinedCard(Modifier.fillMaxWidth()) {
        Column(Modifier.fillMaxWidth().padding(10.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(reference.title, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                if (opened != null && destinations.isNotEmpty()) TextButton(onClick = { forwarding = true }) {
                    Text(stringResource(R.string.teams_visualization_forward))
                }
                if (opened != null) TextButton(onClick = { expanded = !expanded }) {
                    Text(stringResource(if (expanded) R.string.teams_visualization_collapse else R.string.teams_visualization_expand))
                }
            }
            if (failed) {
                Text(stringResource(R.string.teams_data_unavailable))
                TextButton(onClick = { attempt++ }) { Text(stringResource(R.string.teams_visualization_retry)) }
            }
            if (!failed) opened?.let { value ->
                val load = remember(value) { surfaceLoad(value.getJSONObject("bundle"), dark, reference.bindings.keys, value.opt("state")) }
                TeamVisualizationSurface(load, height.coerceIn(32, if (expanded) 880 else 520), { emit = it }) { packet ->
                    when (packet.optString("type")) {
                        "height" -> height = packet.optInt("height", 44)
                        "error" -> { retire(); failed = true }
                        "request" -> {
                            val id = packet.optLong("id", -1)
                            if (id >= 0) coroutines.launch {
                                if (opened !== value) return@launch
                                val result = try { objectOf("id" to id, "value" to handle(packet)) }
                                catch (cancel: CancellationException) { throw cancel }
                                catch (error: Exception) {
                                    val code = (error as? TeamMessageFailure)?.code ?: "DATA_UNAVAILABLE"
                                    // A guest read or patch of a missing record is the guest's error, not lost access.
                                    val guestMiss = code == "DATA_NOT_FOUND" && packet.optString("action") != "watch"
                                    if (opened === value && !guestMiss && terminalVisualizationFailure(code)) {
                                        retire()
                                        failed = true
                                    }
                                    objectOf("id" to id, "error" to code)
                                }
                                if (opened === value) emit?.invoke(surfacePacket("result", result))
                            }
                        }
                    }
                }
            }
        }
    }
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
    proposal?.let { edit ->
        AlertDialog(
            onDismissRequest = { approve(false) },
            title = { Text(stringResource(R.string.teams_visualization_confirm)) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    if (edit.conflict) Text(stringResource(R.string.teams_visualization_conflict))
                    Text(edit.alias + " · " + edit.record)
                    edit.updates.keys().forEach { field ->
                        Text(field + "  " + (edit.previous.opt(field) ?: "—") + " → " + edit.updates.get(field))
                    }
                }
            },
            confirmButton = { TextButton(onClick = { approve(true) }) { Text(stringResource(R.string.teams_visualization_apply)) } },
            dismissButton = { TextButton(onClick = { approve(false) }) { Text(stringResource(android.R.string.cancel)) } },
        )
    }
}
