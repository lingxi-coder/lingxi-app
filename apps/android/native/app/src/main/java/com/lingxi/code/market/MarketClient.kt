package com.lingxi.code.market

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import kotlin.coroutines.coroutineContext

data class MarketDistribution(val appId: String, val versionId: String, val sequence: Long, val format: String, val sizeBytes: Long, val sha256: String, val downloadUrl: String)
class MarketException(val code: String, message: String = code) : Exception(message)

/** Market transport. Authenticated calls never follow HTTP redirects. */
open class MarketClient(val apiRoot: String) {
    init { require(URI(apiRoot).scheme == "https" && URI(apiRoot).host != null && URI(apiRoot).userInfo == null && URI(apiRoot).fragment == null) }
    internal open fun directConnection(address: String) = URL(address).openConnection() as HttpURLConnection

    internal open fun connection(address: String): HttpURLConnection {
        var url = URL(address)
        repeat(6) {
            if(url.protocol != "https" || url.userInfo != null) throw MarketException("INSECURE_URL")
            val c = url.openConnection() as HttpURLConnection
            c.instanceFollowRedirects = false; c.connectTimeout = 15000; c.readTimeout = 30000
            if(c.responseCode in listOf(301,302,303,307,308)) {
                val location = c.getHeaderField("Location") ?: throw MarketException("INVALID_REDIRECT")
                url = URL(url, location); c.disconnect()
            } else return c
        }
        throw MarketException("TOO_MANY_REDIRECTS")
    }
    protected open suspend fun request(path: String, body: JSONObject? = null): JSONObject = requestWithHeaders(path, body)
    suspend fun authenticatedRequest(path: String, bearer: String, body: JSONObject? = null, idempotencyKey: String? = null): JSONObject = requestWithHeaders(path, body, bearer, idempotencyKey)
    /** appTag is the market's strong ETag for a specific reviewed listing revision. */
    internal suspend fun patchBotListing(path: String, bearer: String, revision: Long, fields: JSONObject,
                                         key: String): JSONObject {
        require(path.matches(Regex("/bots/[A-Za-z0-9_-]{1,128}")) && revision in 1..9_007_199_254_740_991L)
        require(fields.length() > 0 && fields.keys().asSequence().all { it == "name" || it == "summary" })
        val tag = "\"app-${path.substringAfterLast('/')}-r$revision\""
        return requestWithHeaders(path, fields, bearer, key, ifMatch = tag)
    }

    internal suspend fun uploadArtifact(path: String, bearer: String, bytes: ByteArray, idempotencyKey: String): JSONObject {
        require(path.matches(Regex("/versions/[A-Za-z0-9_-]{1,128}/artifact")) && bytes.size in 1..25 * 1024 * 1024)
        return requestWithHeaders(path, null, bearer, idempotencyKey, bytes)
    }
    private suspend fun requestWithHeaders(path: String, body: JSONObject?, bearer: String? = null, idempotencyKey: String? = null,
                                           artifact: ByteArray? = null, ifMatch: String? = null): JSONObject {
        val (status, bytes) = exchange(path, body, bearer, idempotencyKey, artifact, ifMatch = ifMatch)
        val json = runCatching { JSONObject(String(bytes, Charsets.UTF_8)) }.getOrElse { throw MarketException("HTTP_$status") }
        if (status !in 200..299) throw MarketException(json.optJSONObject("error")?.optString("code")?.takeIf { it.isNotEmpty() } ?: "HTTP_$status")
        return json
    }
    internal suspend fun botArchive(listing: String, version: String, size: Int, bearer: String): ByteArray {
        val id = Regex("[A-Za-z0-9_-]{1,128}")
        require(listing.matches(id) && version.matches(id) && size in 1..25 * 1024 * 1024)
        val path = "/bots/$listing/versions/$version/download"
        return exchange(path, null, bearer, null, null, archiveSize = size).second
    }
    private suspend fun InputStream.readArchive(size: Int): ByteArray {
        coroutineContext.ensureActive()
        val bytes = ByteArray(size)
        var offset = 0
        while (offset < size) {
            coroutineContext.ensureActive()
            val count = read(bytes, offset, minOf(size - offset, 32 * 1024))
            if (count <= 0) throw MarketException("INVALID_BOT_DOWNLOAD")
            offset += count
        }
        coroutineContext.ensureActive()
        if (read() != -1) throw MarketException("RESPONSE_TOO_LARGE")
        return bytes
    }
    private suspend fun exchange(path: String, body: JSONObject?, bearer: String?, idempotencyKey: String?,
                                 artifact: ByteArray?, archiveSize: Int? = null, ifMatch: String? = null): Pair<Int, ByteArray> = withContext(Dispatchers.IO) {
        require(path.startsWith("/") && !path.startsWith("//") && !path.contains("..") && !path.contains('#'))
        val c = if(body == null && bearer == null) connection(apiRoot.trimEnd('/') + path) else directConnection(apiRoot.trimEnd('/') + path).apply {
            instanceFollowRedirects = false; connectTimeout = 15000; readTimeout = 30000
            requestMethod = when { artifact != null -> "PUT"; ifMatch != null -> "PATCH"; body == null -> "GET"; else -> "POST" }
            if (ifMatch != null) setRequestProperty("If-Match", ifMatch)
            if (bearer != null) { useCaches = false; setRequestProperty("Authorization", "Bearer $bearer") }
            if (idempotencyKey != null) setRequestProperty("Idempotency-Key", idempotencyKey)
        }
        try {
            if (artifact != null || body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", if (artifact != null) "application/octet-stream" else "application/json")
                if (artifact != null) c.setFixedLengthStreamingMode(artifact.size)
                coroutineContext.ensureActive()
                c.outputStream.use { it.write(artifact ?: body.toString().toByteArray()) }
            }
            val status = c.responseCode
            if (archiveSize != null) {
                // A download error never carries usable package data. Discard it without buffering the body.
                if (status != 200) throw MarketException("INVALID_BOT_DOWNLOAD")
                return@withContext status to c.inputStream.use { it.readArchive(archiveSize) }
            }
            val ok = status in 200..299
            val limit = 2 * 1024 * 1024
            val bytes = (if(ok) c.inputStream else c.errorStream)?.use { input ->
                val output = java.io.ByteArrayOutputStream(); val buffer = ByteArray(8192)
                while(true) { coroutineContext.ensureActive(); val n=input.read(buffer); if(n<0) break; if(output.size()+n>limit) throw MarketException("RESPONSE_TOO_LARGE"); output.write(buffer,0,n) }; output.toByteArray()
            } ?: ByteArray(0)
            status to bytes
        } finally { c.disconnect() }
    }
    open suspend fun download(d: MarketDistribution, target: File, progress: (Long,Long)->Unit) = withContext(Dispatchers.IO) {
        if(d.sizeBytes !in 1..25L*1024*1024 || !d.sha256.matches(Regex("[a-fA-F0-9]{64}"))) throw MarketException("INVALID_ARTIFACT")
        val c=connection(d.downloadUrl)
        try {
            if(c.responseCode !in 200..299) throw MarketException("HTTP_${c.responseCode}")
            val digest=MessageDigest.getInstance("SHA-256"); var bytes=0L
            c.inputStream.use { input -> target.outputStream().use { out -> val b=ByteArray(32768); while(true) {
                coroutineContext.ensureActive(); val n=input.read(b); if(n<0) break; bytes+=n
                if(bytes>d.sizeBytes) throw MarketException("SIZE_MISMATCH"); digest.update(b,0,n); out.write(b,0,n); progress(bytes,d.sizeBytes)
            } } }
            if(bytes!=d.sizeBytes) throw MarketException("SIZE_MISMATCH")
            if(digest.digest().joinToString("") { "%02x".format(it) }!=d.sha256.lowercase()) throw MarketException("HASH_MISMATCH")
        } finally { c.disconnect() }
    }
}
