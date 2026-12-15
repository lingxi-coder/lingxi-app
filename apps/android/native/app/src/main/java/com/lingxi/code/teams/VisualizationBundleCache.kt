package com.lingxi.code.teams

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

internal data class VisualizationBundleKey(
    val uid: String, val team: String, val generation: Long, val channelGeneration: Long,
    val conversation: String, val page: String, val version: String,
)

/** Immutable strings only. Each mount gets its own JSON wrappers and freshly authorized state. */
internal data class VisualizationContent(val html: String, val assets: List<Asset>) {
    data class Asset(val name: String, val mime: String, val data: String)

    fun bundle(title: String): JSONObject {
        val values = JSONObject()
        for (asset in assets) values.put(asset.name, objectOf("mime" to asset.mime, "data" to asset.data))
        return objectOf("title" to title, "html" to html, "assets" to values)
    }
}

internal class VisualizationBundleCache(
    private val limit: Int = 16 * 1024 * 1024,
    private val evictionScope: CoroutineScope? = null,
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private data class Entry(val manifest: String, val content: VisualizationContent, val bytes: Long, val expires: Long)
    private val entries = LinkedHashMap<VisualizationBundleKey, Entry>(16, 0.75f, true)
    private var eviction: Job? = null
    internal val size: Int get() = synchronized(this) { entries.size }
    @Volatile var epoch = 0L
        private set

    @Synchronized fun get(key: VisualizationBundleKey, manifest: String): VisualizationContent? {
        val entry = entries[key] ?: return null
        if (entry.expires > now() && entry.manifest == manifest) return entry.content
        entries.remove(key)
        return null
    }

    @Synchronized fun put(key: VisualizationBundleKey, manifest: String, content: VisualizationContent, started: Long) {
        // Sign-out, loss of access or memory pressure during a download must win.
        if (epoch != started) return
        val bytes = 2L * (manifest.length.toLong() + content.html.length + content.assets.sumOf {
            it.data.length.toLong() + it.name.length + it.mime.length
        })
        if (bytes > limit) return
        entries.remove(key)
        val time = now()
        entries.values.removeAll { it.expires <= time }
        var retained = entries.values.sumOf { it.bytes }
        val oldest = entries.values.iterator()
        while (entries.size >= 16 || retained + bytes > limit) {
            retained -= oldest.next().bytes
            oldest.remove()
        }
        entries[key] = Entry(manifest, content, bytes, time + 300_000L)
        if (eviction == null) eviction = evictionScope?.launch {
            while (true) {
                val wait = synchronized(this@VisualizationBundleCache) {
                    if (eviction !== coroutineContext[Job]) return@launch
                    val current = now()
                    entries.values.removeAll { it.expires <= current }
                    val next = entries.values.minOfOrNull { it.expires }
                    if (next == null) {
                        eviction = null
                        return@launch
                    }
                    next - current
                }
                delay(wait)
            }
        }
    }

    @Synchronized fun clear(key: VisualizationBundleKey? = null) {
        epoch++
        if (key == null) entries.clear() else entries.remove(key)
        if (entries.isEmpty()) {
            eviction?.cancel()
            eviction = null
        }
    }

    companion object {
        val shared = VisualizationBundleCache(evictionScope = CoroutineScope(Dispatchers.Default))
    }
}
