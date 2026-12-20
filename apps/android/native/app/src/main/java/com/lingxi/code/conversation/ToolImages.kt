package com.lingxi.code.conversation

import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

data class ToolImage(val mediaType: String, val base64: String? = null, val reference: String? = null)

private val toolImageName = Regex("""(?:computer|read|(?:.*[_./:])?(?:view_?image|read_?image|screenshot))""", RegexOption.IGNORE_CASE)
private const val MAX_BASE64_LENGTH = ((20 * 1024 * 1024 + 2) / 3) * 4
private val remoteToolImage = Regex("""[0-9a-fA-F-]{36}:[em]:[0-9]{1,16}:[0-9]{1,4}""")

internal fun toolImages(tool: String, json: String): List<ToolImage> {
    if (!toolImageName.matches(tool)) return emptyList()
    val root = runCatching { JSONTokener(json).nextValue() }.getOrNull()
    fun image(block: JSONObject?): ToolImage? {
        if (block == null || block.optString("type") != "image") return null
        val file = block.optJSONObject("file")
        val source = block.optJSONObject("source")
        val mime = (file?.opt("type") ?: source?.opt("media_type") ?: block.opt("mimeType")) as? String ?: return null
        if (mime !in listOf("image/png", "image/jpeg", "image/gif", "image/webp")) return null
        if (source?.optString("type") == "remote") {
            val ref = source.optString("ref").takeIf(remoteToolImage::matches) ?: return null
            return ToolImage(mime, reference = ref)
        }
        if (source != null && source.optString("type") != "base64") return null
        val data = (file?.opt("base64") ?: source?.opt("data") ?: block.opt("data")) as? String ?: return null
        if (data.length !in 16..MAX_BASE64_LENGTH || data.length % 4 != 0) return null
        return ToolImage(mime, base64 = data)
    }
    val steps = (root as? JSONObject)?.optJSONArray("results")
    val blocks = steps ?: root as? JSONArray ?: return listOfNotNull(image(root as? JSONObject))
    return (0 until blocks.length()).mapNotNull { index ->
        val block = blocks.optJSONObject(index)
        image(if (steps != null) block?.optJSONObject("result") else block)
    }
}
