package com.lingxi.code.bots

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.BuildConfig
import com.lingxi.code.account.AccountTokens
import com.lingxi.code.apps.AppPublicationReceipts
import com.lingxi.code.apps.requireBotMarketApiRoot
import com.lingxi.code.market.MarketClient
import com.lingxi.code.market.MarketException
import com.lingxi.code.safety.SharingConsent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.util.UUID
import kotlin.coroutines.coroutineContext

internal data class BotReleaseReceipt(val listing: String, val version: String, val status: String)
internal data class BotMarketRequest(val path: String, val key: String? = null, val body: JSONObject? = null, val archive: ByteArray? = null,
                                     val listingRevision: Long? = null)

internal data class BotListingChange(
    val listing: String, val revision: Long, val name: String, val summary: String,
    val newName: String, val newSummary: String,
)

internal class BotListingApproval(val change: BotListingChange) : Exception()

/** Readers and writers share the receipt scope, including across publisher instances. */
private object Publishing {
    private class Lease(val mutex: Mutex = Mutex(), var participants: Int = 0)
    private val scopes = mutableMapOf<String, Lease>()

    suspend fun <T> withLock(scope: String, action: suspend () -> T): T {
        val lease = synchronized(scopes) {
            scopes.getOrPut(scope) { Lease() }.also { it.participants++ }
        }
        try {
            return lease.mutex.withLock { action() }
        } finally {
            // Count both the holder and suspended waiters, even when a waiter is cancelled.
            synchronized(scopes) { if (--lease.participants == 0) scopes.remove(scope) }
        }
    }
}

private val marketId = Regex("[A-Za-z0-9_-]{1,128}")
private val versionStates = setOf("awaiting_upload", "uploading", "uploaded", "queued", "processing",
    "pending_review", "published", "rejected", "failed", "cancelled")

private fun checkedId(value: String): String = value.takeIf(marketId::matches) ?: throw MarketException("INVALID_MARKET_ID")

/** POST identities are durable and scoped to this market, author, Bot and immutable release.
 * Never follow a server-provided upload URL. Only the exact canonical path is accepted.
 */
internal class BotMarketPublisher(
    root: File, apiRoot: String, owner: String, botId: String,
    private val verifyOwner: () -> Unit,
    private val send: suspend (BotMarketRequest) -> JSONObject,
) {
    private val scope = botMarketHash(org.json.JSONArray(listOf(apiRoot, owner, botId)).toString().toByteArray())
    private val receipts = AppPublicationReceipts(File(root, scope))

    private fun key(value: String) = botMarketHash("$scope/$value".toByteArray())
    private fun read(name: String) = receipts.getString(name, null)
    private suspend fun call(request: BotMarketRequest): JSONObject {
        coroutineContext.ensureActive()
        verifyOwner()
        val result = send(request)
        verifyOwner()
        return result
    }

    private fun status(data: JSONObject, listing: String, version: String, reviewed: BotMarketPackage? = null): BotReleaseReceipt {
        check(data.get("id") == version && data.get("appId") == listing &&
            data.get("resourceKind") == "bot" && data.get("schema") == 3)
        val state = data.getString("status")
        check(state in versionStates)
        if (reviewed != null) {
            check(data.get("expectedBytes") == reviewed.byteCount)
            // A lost PUT acknowledgement is recoverable only if the server already holds the exact reviewed bytes.
            if (state in setOf("uploaded", "queued", "processing", "pending_review", "published", "rejected")) {
                check(data.opt("sha256") == reviewed.sha256 && data.opt("sizeBytes") == reviewed.byteCount)
            } else check(data.isNull("sha256") || data.get("sha256") == reviewed.sha256)
            // Once ingested, the receipt must bind the manifest and complete inventory as well as the ZIP.
            if (state in setOf("pending_review", "published", "rejected") || !data.isNull("releaseDigest")) {
                check(data.opt("releaseDigest") == reviewed.releaseDigest())
            }
        }
        return BotReleaseReceipt(listing, version, state)
    }

    suspend fun latest(refresh: Boolean = false): BotReleaseReceipt? = withContext(Dispatchers.IO) {
        Publishing.withLock(scope) {
            verifyOwner()
            val listing = checkedId(read("listing") ?: return@withLock null)
            val version = checkedId(read("latest") ?: return@withLock null)
            if (refresh) {
                val receipt = status(call(BotMarketRequest("/versions/$version")), listing, version)
                receipts.save("$version:status", receipt.status)
                receipt
            } else read("$version:status")?.takeIf { it in versionStates }?.let { BotReleaseReceipt(listing, version, it) }
        }
    }

    /** Public listing fields have a separate lifetime from version uploads.
     * Changing them requires a second confirmation of the live before/after pair. */
    private suspend fun reconcileListing(listing: String, reviewed: BotMarketPackage, approved: BotListingChange?) {
        val path = "/bots/$listing"
        fun revision(data: JSONObject): Long {
            check(data.get("resourceKind") == "bot" && data.get("id") == listing &&
                data.getJSONObject("permissions").get("canEdit") == true)
            val value = data.get("revision")
            check(value is Int || value is Long)
            return (value as Number).toLong().also { check(it in 1..9_007_199_254_740_991L) }
        }
        val current = call(BotMarketRequest(path))
        val version = revision(current)
        val draft = reviewed.draft
        val name = current.get("name") as String
        val summary = current.get("summary") as String
        if (name == draft.name && summary == draft.summary) return
        val change = BotListingChange(listing, version, name, summary, draft.name, draft.summary)
        if (approved == null) throw BotListingApproval(change)
        if (approved != change) throw MarketException("REVISION_CONFLICT")
        val fields = JSONObject()
        if (name != draft.name) fields.put("name", draft.name)
        if (summary != draft.summary) fields.put("summary", draft.summary)
        val updated = call(BotMarketRequest(path, key("metadata/$listing/$version/${reviewed.reviewDigest}"),
            fields, listingRevision = version))
        check(revision(updated) == version + 1 && updated.get("name") == draft.name && updated.get("summary") == draft.summary)
    }

    suspend fun submit(reviewed: BotMarketPackage, confirmedDigest: String,
                       approved: BotListingChange? = null): BotReleaseReceipt = withContext(Dispatchers.IO) {
        Publishing.withLock(scope) {
            verifyOwner()
            require(confirmedDigest == reviewed.reviewDigest)
            val metadata = reviewed.draft.listing()
            val known = read("listing")?.let(::checkedId)
            val listing = known ?: run {
                val created = call(BotMarketRequest("/bots", key("create"), metadata))
                check(created.getString("resourceKind") == "bot")
                checkedId(created.getString("id")).also { receipts.save("listing", it) }
            }
            if (known != null) reconcileListing(listing, reviewed, approved)
            // A summary edit alone leaves the immutable artifact unchanged. Keep
            // its existing version receipt and avoid issuing a duplicate upload.
            val archiveReceipt = "artifact:" + reviewed.sha256
            val release = read(archiveReceipt) ?: reviewed.reviewDigest
            var attempt = read("$release:attempt") ?: "initial"
            var version = read("$release:$attempt:id")?.let(::checkedId)
            var phase = "awaiting_upload"
            if (version != null) {
                val current = call(BotMarketRequest("/versions/$version"))
                val receipt = status(current, listing, version, reviewed)
                receipts.save(archiveReceipt, release)
                phase = receipt.status
                if (phase == "failed" && current.optJSONObject("error")?.optString("code") == "UPLOAD_EXPIRED") {
                    attempt = UUID.randomUUID().toString()
                    receipts.save("$release:attempt", attempt)
                    version = null
                    phase = "awaiting_upload"
                } else if (phase !in setOf("awaiting_upload", "uploaded")) {
                    receipts.save("$version:status", phase)
                    return@withLock receipt
                }
            }
            val command = "$release:$attempt"
            if (version == null) {
                val created = call(BotMarketRequest("/bots/$listing/versions", key("$command:create"), reviewed.versionBody()))
                version = checkedId(created.getString("id"))
                check(status(created, listing, version, reviewed).status == "awaiting_upload")
                val upload = created.getJSONObject("upload")
                check(upload.getString("method") == "PUT" && upload.getString("contentType") == "application/octet-stream" &&
                    upload.getString("path") == "/api/v3/versions/$version/artifact")
                receipts.save("$command:id", version)
                receipts.save(archiveReceipt, release)
            }
            receipts.save("latest", version)
            if (phase == "awaiting_upload") {
                val bytes = reviewed.bytes()
                val upload = call(BotMarketRequest("/versions/$version/artifact", key("$command:upload"), archive = bytes))
                check(upload.getString("id") == version && upload.getString("sha256") == reviewed.sha256 &&
                    upload.getLong("sizeBytes") == bytes.size.toLong())
            }
            val submitted = call(BotMarketRequest("/versions/$version/publish", key("$command:publish"), JSONObject()))
            val receipt = status(submitted, listing, version, reviewed)
            receipts.save("$version:status", receipt.status)
            receipt
        }
    }

    companion object {
        fun create(context: Context, user: FirebaseUser, botId: String, stillCurrent: () -> Boolean): BotMarketPublisher {
            val client = MarketClient(requireBotMarketApiRoot(BuildConfig.BOT_MARKET_API_ROOT))
            val auth = FirebaseAuth.getInstance()
            fun checkOwner() {
                if (auth.currentUser !== user || !SharingConsent.acceptedTerms() || !stillCurrent()) throw MarketException("BOT_CHANGED")
            }
            return BotMarketPublisher(File(context.noBackupFilesDir, "bot-market-publications"), client.apiRoot,
                user.uid, botId, ::checkOwner) { request ->
                val token = AccountTokens.token(auth, user) ?: throw MarketException("SIGN_IN_REQUIRED")
                checkOwner()
                val response = if (request.archive != null) {
                    client.uploadArtifact(request.path, token, request.archive, checkNotNull(request.key))
                } else if (request.listingRevision != null) {
                    client.patchBotListing(request.path, token, request.listingRevision, checkNotNull(request.body),
                        checkNotNull(request.key))
                } else client.authenticatedRequest(request.path, token, request.body, request.key)
                response.getJSONObject("data")
            }
        }
    }
}
