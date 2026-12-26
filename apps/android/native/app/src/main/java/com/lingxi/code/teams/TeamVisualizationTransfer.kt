package com.lingxi.code.teams

import android.util.Base64
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** Bound both input and output. Android encoders may copy a non-array-backed CharBuffer. */
internal class VisualizationTextEncoder(text: String, charset: Charset) {
    private val input = CharBuffer.wrap(text)
    private val encoder = charset.newEncoder().onMalformedInput(CodingErrorAction.REPLACE)
    val hasMore get() = input.position() < input.capacity()

    fun encodeNext(output: ByteBuffer) {
        val start = input.position()
        input.limit(minOf(input.capacity(), start + 256 * 1024))
        // An unmatched high surrogate at a non-final boundary stays in the input for the next call.
        val result = encoder.encode(input, output, input.limit() == input.capacity())
        if (result.isError || input.position() == start || (!hasMore && !encoder.flush(output).isUnderflow)) {
            throw TeamMessageFailure("INVALID_DATA")
        }
    }
}

/** Only foreground mounts download. Queue whole buffers fairly, never partial reservations. */
internal class VisualizationDownloadBudget(private val bytes: Int, private val slots: Int) {
    private data class Available(val bytes: Int, val slots: Int)
    private val available = MutableStateFlow(Available(bytes, slots))
    private val admission = Mutex()

    suspend fun <T> download(size: Int, block: suspend () -> T): T {
        require(size in 1..bytes)
        admission.withLock {
            available.first { it.slots > 0 && it.bytes >= size }
            available.update { Available(it.bytes - size, it.slots - 1) }
        }
        try {
            currentCoroutineContext().ensureActive()
            return block()
        } finally {
            available.update { Available(it.bytes + size, it.slots + 1) }
        }
    }
}

internal object TeamVisualizationTransfer {
    const val maximumBytes = 50 * 1024 * 1024
    const val partBytes = 2 * 1024 * 1024
    const val editableChars = 128 * 1024
    private const val concurrentParts = 2
    private val downloads = VisualizationDownloadBudget(maximumBytes, slots = 2)

    data class Prepared(val manifest: JSONObject, val payload: ByteArray)

    private fun digest(bytes: ByteArray, start: Int = 0, size: Int = bytes.size): String =
        MessageDigest.getInstance("SHA-256").apply { update(bytes, start, size) }
            .digest().joinToString("") { "%02x".format(it.toInt() and 255) }

    suspend fun prepare(bundle: JSONObject): Prepared = withContext(Dispatchers.Default) {
        val html = bundle.getString("html")
        if (html.isBlank()) throw TeamMessageFailure("INVALID_DATA")
        val assets = bundle.getJSONObject("assets")
        val names = assets.keys().asSequence().sorted().toList()
        val htmlBytes = htmlByteLength(html)
        val size = names.fold(htmlBytes) { total, name ->
            total + assets.getJSONObject(name).getString("data").length
        }
        if (size > maximumBytes) throw TeamMessageFailure("VISUALIZATION_TOO_LARGE")
        val payload = ByteArray(size.toInt())
        val output = ByteBuffer.wrap(payload)
        fun append(text: String, charset: Charset, expectedBytes: Int) {
            val encoder = VisualizationTextEncoder(text, charset)
            val start = output.position()
            output.limit(start + expectedBytes)
            while (encoder.hasMore) {
                ensureActive()
                encoder.encodeNext(output)
            }
            if (output.position() != start + expectedBytes) throw TeamMessageFailure("INVALID_DATA")
        }
        append(html, Charsets.UTF_8, htmlBytes.toInt())
        val manifestAssets = JSONArray()
        for (name in names) {
            val asset = assets.getJSONObject(name)
            val content = asset.getString("data")
            append(content, Charsets.US_ASCII, content.length)
            manifestAssets.put(objectOf("name" to name, "mime" to asset.getString("mime"), "bytes" to content.length))
        }
        val parts = JSONArray()
        for (offset in payload.indices step partBytes) {
            ensureActive()
            parts.put(digest(payload, offset, minOf(partBytes, payload.size - offset)))
        }
        Prepared(objectOf("title" to bundle.getString("title"), "htmlBytes" to htmlBytes.toInt(), "assets" to manifestAssets, "parts" to parts), payload)
    }

    suspend fun upload(transfer: Prepared, plan: JSONObject, request: suspend (JSONObject) -> JSONObject) {
        val message = plan.getString("message")
        val version = plan.getString("version")
        val missing = plan.getJSONArray("missing")
        val parts = transfer.manifest.getJSONArray("parts").length()
        if (missing.length() > parts) throw TeamMessageFailure("INVALID_DATA")
        val indices = List(missing.length()) { missing.get(it) as? Int ?: throw TeamMessageFailure("INVALID_DATA") }
        if (indices.any { it !in 0 until parts } || indices.distinct().size != indices.size) throw TeamMessageFailure("INVALID_DATA")
        val next = AtomicInteger()
        coroutineScope {
            repeat(minOf(concurrentParts, indices.size)) {
                launch {
                    while (true) {
                        ensureActive()
                        val index = indices.getOrNull(next.getAndIncrement()) ?: break
                        val start = index * partBytes
                        val data = withContext(Dispatchers.Default) {
                            Base64.encodeToString(transfer.payload, start, minOf(partBytes, transfer.payload.size - start), Base64.NO_WRAP)
                        }
                        ensureActive()
                        request(objectOf("action" to "putPart", "message" to message, "version" to version, "index" to index, "data" to data))
                    }
                }
            }
        }
    }

    suspend fun open(
        key: VisualizationBundleKey? = null,
        cache: VisualizationBundleCache = VisualizationBundleCache.shared,
        request: suspend (JSONObject) -> JSONObject,
    ): JSONObject {
        currentCoroutineContext().ensureActive()
        val epoch = cache.epoch
        val opened = try {
            request(objectOf("action" to "open"))
        } catch (error: TeamMessageFailure) {
            if (key != null && terminalVisualizationFailure(error.code)) cache.clear(key)
            throw error
        }
        currentCoroutineContext().ensureActive()
        val manifest = opened.getJSONObject("package")
        val title = manifest.getString("title")
        val state = opened.get("state")
        val htmlBytes = manifest.getInt("htmlBytes")
        val assets = manifest.getJSONArray("assets")
        val parts = manifest.getJSONArray("parts")
        if (htmlBytes !in 1..maximumBytes || assets.length() > 32 || parts.length() > maximumBytes / partBytes) throw TeamMessageFailure("INVALID_DATA")
        var total = htmlBytes
        for (index in 0 until assets.length()) {
            val bytes = assets.getJSONObject(index).getInt("bytes")
            if (bytes !in 0..maximumBytes - total) throw TeamMessageFailure("INVALID_DATA")
            total += bytes
        }
        if (parts.length() != (total + partBytes - 1) / partBytes) throw TeamMessageFailure("INVALID_DATA")
        fun mount(content: VisualizationContent) =
            objectOf("bundle" to content.bundle(title), "htmlBytes" to htmlBytes, "state" to state,
                "bindings" to opened.optJSONArray("bindings"))
        val identity = if (key == null) "" else manifest.toString()
        if (key != null) cache.get(key, identity)?.let { return mount(it) }
        val content = downloads.download(total) {
            // An earlier queued mount may have completed while this one waited.
            if (key != null) cache.get(key, identity)?.let { return@download it }
            readContent(total, htmlBytes, assets, parts, request).also {
                currentCoroutineContext().ensureActive()
                if (key != null) cache.put(key, identity, it, epoch)
            }
        }
        return mount(content)
    }

    private suspend fun readContent(
        total: Int, htmlBytes: Int, assets: JSONArray, parts: JSONArray,
        request: suspend (JSONObject) -> JSONObject,
    ): VisualizationContent {
        val payload = ByteArray(total)
        val hashes = List(parts.length()) { parts.getString(it) }
        val next = AtomicInteger()
        coroutineScope {
            repeat(minOf(concurrentParts, hashes.size)) {
                launch {
                    while (true) {
                        ensureActive()
                        val index = next.getAndIncrement()
                        if (index >= hashes.size) break
                        val start = index * partBytes
                        val expectedSize = minOf(partBytes, total - start)
                        val response = request(objectOf("action" to "readPart", "index" to index))
                        withContext(Dispatchers.Default) {
                            val data = response.getString("data")
                            if (data.length != (expectedSize + 2) / 3 * 4) throw TeamMessageFailure("INVALID_DATA")
                            val bytes = java.util.Base64.getDecoder().decode(data)
                            if (bytes.size != expectedSize || digest(bytes) != hashes[index]) throw TeamMessageFailure("INVALID_DATA")
                            ensureActive()
                            bytes.copyInto(payload, start)
                        }
                    }
                }
            }
        }
        return withContext(Dispatchers.Default) {
            val html = payload.decodeToString(0, htmlBytes, throwOnInvalidSequence = true)
            if (html.isBlank()) throw TeamMessageFailure("INVALID_DATA")
            val names = mutableSetOf<String>()
            var start = htmlBytes
            val decoded = List(assets.length()) { index ->
                ensureActive()
                val asset = assets.getJSONObject(index)
                val name = asset.getString("name")
                val count = asset.getInt("bytes")
                if (!names.add(name)) throw TeamMessageFailure("INVALID_DATA")
                val data = payload.decodeToString(start, start + count, throwOnInvalidSequence = true)
                start += count
                VisualizationContent.Asset(name, asset.getString("mime"), data)
            }
            VisualizationContent(html, decoded)
        }
    }
}
