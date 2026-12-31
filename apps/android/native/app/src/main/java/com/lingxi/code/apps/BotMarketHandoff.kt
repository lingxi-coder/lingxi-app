package com.lingxi.code.apps

import com.lingxi.code.account.AccountTokens
import com.lingxi.code.safety.ReportButton
import com.lingxi.code.safety.ReportKind

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.BuildConfig
import com.lingxi.code.R
import com.lingxi.code.market.MarketClient
import com.lingxi.code.navigation.DeepLink
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.URI
import java.util.UUID

internal fun requireBotMarketApiRoot(value: String): String = URI(value).also { root ->
    require(root.scheme == "https" && root.host != null && root.rawUserInfo == null && root.rawQuery == null && root.rawFragment == null && root.rawPath == "/api/v3/") { "Invalid Bot market endpoint" }
}.toString()

/** Only public identities and an authenticated receipt. No credentials or resource bindings. */
data class BotMarketHandoff(val listingId: String, val versionId: String? = null, val intentId: String? = null,
    val requestId: String = UUID.randomUUID().toString(), val status: String = "awaiting_desktop", val instanceId: String? = null) {
    init { require(validId(listingId)); require(versionId == null || validId(versionId)); require(intentId == null || validId(intentId)) }
    val canRestart: Boolean get() = intentId != null && status in setOf("awaiting_desktop", "claimed", "replaced", "expired")
    val canShare: Boolean get() = status != "replaced" && status != "expired"
    val desktopUrl: String get() = DeepLink.build("market/bot/$listingId", buildMap { versionId?.let { put("versionId", it) }; intentId?.let { put("intentId", it) } })
    val marketUrl: String get() = URI(BuildConfig.LOCAL_APP_MARKET_API_ROOT).let { URI(it.scheme, null, it.host, it.port, "/bots/$listingId", "platform=macos", null).toString() }
    fun save(context: Context) { preferences(context).edit().putString(key(), JSONObject().put("listingId", listingId).put("versionId", versionId).put("intentId", intentId).put("requestId", requestId).put("status", status).put("instanceId", instanceId).toString()).apply() }
    suspend fun resolve(context: Context, create: Boolean, restart: Boolean = false, abandonCommit: Boolean = false): BotMarketHandoff {
        val api = MarketClient(requireBotMarketApiRoot(BuildConfig.BOT_MARKET_API_ROOT))
        val user = FirebaseAuth.getInstance().currentUser ?: error("Sign in to track this Desktop download")
        val owner = user.uid
        val token = AccountTokens.token(FirebaseAuth.getInstance(), user) ?: error("Sign in again")
        check(FirebaseAuth.getInstance().currentUser?.uid == owner) { "Account changed during handoff" }
        var version = versionId ?: pending(context)?.takeIf { it.requestId == requestId }?.versionId
        if (intentId == null && !create) return this
        if (intentId == null && version == null) version = api.authenticatedRequest("/bots/$listingId", token).getJSONObject("data").getJSONObject("currentVersion").getString("id")
        var result = if (intentId != null) {
            val path = "/bot-install-intents/$intentId"
            if (restart) api.authenticatedRequest("$path/restart", token, JSONObject().apply {
                if (abandonCommit) put("abandonCommit", true)
            }, requestId).getJSONObject("data")
            else api.authenticatedRequest(path, token).getJSONObject("data")
        } else {
            check(FirebaseAuth.getInstance().currentUser?.uid == owner) { "Account changed during handoff" }
            copy(versionId = version).save(context) // fixed command identity is persisted before POST; ACK loss replays it.
            api.authenticatedRequest("/bot-install-intents", token, JSONObject().put("listingId", listingId).put("versionId", version), requestId).getJSONObject("data")
        }
        check(FirebaseAuth.getInstance().currentUser?.uid == owner) { "Account changed during handoff" }
        check(result.getString("listingId") == listingId && (version == null || result.getString("versionId") == version)) { "Handoff release changed" }
        check(restart || intentId == null || result.getString("id") == intentId) { "Handoff identity changed" }
        val followed = mutableSetOf(result.getString("id"))
        while (result.has("replacementId")) {
            val replacementId = result.getString("replacementId")
            check(validId(replacementId) && followed.size < 20 && followed.add(replacementId)) { "Invalid Desktop receipt" }
            val previous = result
            result = api.authenticatedRequest("/bot-install-intents/$replacementId", token).getJSONObject("data")
            check(FirebaseAuth.getInstance().currentUser?.uid == owner) { "Account changed during handoff" }
            check(result.getString("id") == replacementId && result.getString("listingId") == listingId &&
                result.getString("versionId") == previous.getString("versionId") &&
                result.getString("releaseDigest") == previous.getString("releaseDigest")) { "Handoff release changed" }
        }
        val receiptStatus = result.getString("status")
        check(receiptStatus in setOf("awaiting_desktop", "claimed", "committing", "replaced", "installed", "expired")) { "Invalid Desktop receipt" }
        if (receiptStatus == "installed") check(result.optString("instanceId").matches(Regex("^[A-Za-z0-9_-]{22}$"))) { "Desktop receipt has no committed instance" }
        return copy(versionId = result.getString("versionId"), intentId = result.getString("id"), status = result.getString("status"), instanceId = result.optString("instanceId").takeIf { it.isNotBlank() && it != "null" }).also { it.save(context) }
    }
    companion object {
        private fun validId(value: String) = Regex("^[A-Za-z0-9_-]{1,128}$").matches(value)
        private fun preferences(context: Context) = context.getSharedPreferences("bot-market-handoffs", Context.MODE_PRIVATE)
        private fun key() = "pending:" + (FirebaseAuth.getInstance().currentUser?.uid ?: "anonymous")
        fun pending(context: Context): BotMarketHandoff? = runCatching {
            val json = JSONObject(preferences(context).getString(key(), null) ?: return null)
            fun optional(key: String) = json.optString(key).takeIf { it.isNotBlank() && it != "null" }
            BotMarketHandoff(json.getString("listingId"), optional("versionId"), optional("intentId"), json.getString("requestId"), json.getString("status"), optional("instanceId"))
        }.getOrNull()
    }
}

@Composable
fun BotMarketHandoffPage(listingId: String, versionId: String?, intentId: String?, onBack: () -> Unit,
                         onReview: (() -> Unit)? = null) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val owner = LocalLifecycleOwner.current
    var handoff by remember(listingId, versionId, intentId) { mutableStateOf(BotMarketHandoff.pending(context)?.takeIf { it.listingId == listingId && (versionId == null || it.versionId == versionId) && (intentId == null || it.intentId == intentId) } ?: BotMarketHandoff(listingId, versionId, intentId)) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var confirmRecovery by remember(handoff.intentId) { mutableStateOf(false) }
    suspend fun refresh(restart: Boolean = false, abandonCommit: Boolean = false) {
        if (busy) return
        busy = true
        try { handoff = handoff.resolve(context, false, restart, abandonCommit); error = null }
        catch (failure: Exception) { error = failure.message }
        finally { busy = false }
    }
    LaunchedEffect(listingId, versionId, intentId) { handoff.save(context); if (handoff.intentId != null) refresh() }
    DisposableEffect(owner, handoff.intentId) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME && handoff.intentId != null) scope.launch { refresh() } }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        TextButton(onClick = onBack) { Text(stringResource(R.string.remote_back)) }
        val review = onReview.takeIf { intentId == null }
        Text(stringResource(when {
            review != null -> R.string.bot_market_title
            handoff.status == "installed" -> R.string.bot_market_downloaded_desktop
            else -> R.string.bot_market_continue_desktop
        }), style = MaterialTheme.typography.headlineSmall)
        ReportButton(ReportKind.BOT, listingId)
        Text(stringResource(R.string.bot_market_listing) + " · " + listingId)
        handoff.versionId?.let { Text(stringResource(R.string.bot_market_release) + " · " + it) }
        Button(enabled = !busy, onClick = { runCatching { handoff.save(context); LocalAppBrowser.openBotMarket(context, handoff) }.onFailure { error = it.message } }) { Text(stringResource(R.string.bot_market_view)) }
        if (review != null) {
            com.lingxi.code.bots.BotMarketCopyAction(listingId, handoff.versionId, enabled = !busy, onReview = review)
        }
        Text(stringResource(R.string.bot_market_desktop_setup_hint))
        val sendLabel = stringResource(R.string.bot_market_send_desktop)
        Button(enabled = !busy && handoff.canShare, onClick = { scope.launch { busy = true; try {
            handoff = handoff.resolve(context, true)
            check(handoff.canShare) { "Generate a new Desktop install link" }
            val share = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, handoff.desktopUrl)
            context.startActivity(Intent.createChooser(share, sendLabel)); error = null
        } catch (failure: Exception) { error = failure.message } finally { busy = false } } }) { Text(sendLabel) }
        if (handoff.intentId != null) Button(enabled = !busy, onClick = { scope.launch { refresh() } }) { Text(stringResource(R.string.bot_market_check_download)) }
        if (handoff.canRestart) Button(enabled = !busy, onClick = { scope.launch { refresh(restart = true) } }) { Text("Generate a new Desktop install link") }
        if (handoff.status == "expired") Text("The install link expired. Generate a new link to continue with the same release.")
        if (handoff.status == "committing") {
            Text("Continue on the Desktop that started installation.")
            Button(enabled = !busy, onClick = { confirmRecovery = true }) { Text("Original Desktop unavailable") }
        }
        if (review == null || handoff.intentId != null) {
            Text(stringResource(if (handoff.status == "installed") R.string.bot_market_installed_note else R.string.bot_market_handoff_saved_note), style = MaterialTheme.typography.bodySmall)
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
    if (confirmRecovery) AlertDialog(onDismissRequest = { confirmRecovery = false },
        title = { Text("Generate a new Desktop install link") },
        text = { Text("The original Desktop may already have created the Bot.") },
        confirmButton = { TextButton(onClick = {
            confirmRecovery = false
            scope.launch { refresh(restart = true, abandonCommit = true) }
        }) { Text("Confirm new install link") } },
        dismissButton = { TextButton(onClick = { confirmRecovery = false }) { Text("Cancel") } })
}
