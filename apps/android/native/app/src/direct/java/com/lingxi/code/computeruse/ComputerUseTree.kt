package com.lingxi.code.computeruse

import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject

internal const val COMPUTER_USE_MAX_NODES = 500

/**
 * Budget the exact escaped wire representation. A one-byte difference between the two
 * boolean literals matters when the entire tree fits only with truncated=true.
 */
internal class ComputerUseTree(
    target: ComputerUseWindowTarget,
    generation: Long,
    capturedAt: Long,
    private val byteLimit: Int = 512 * 1024,
) {
    private val prefix = JSONObject()
        .put("package_name", target.packageName)
        .put("activity_name", JSONObject.NULL)
        .put("window_id", target.windowId)
        .put("generation", generation)
        .put("captured_at_ms", capturedAt)
        .toString().dropLast(1) + ",\"nodes\":["
    private val truncatedSuffix = "],\"truncated\":true}"
    private val fullSuffix = "],\"truncated\":false}"
    private var bytes = prefix.toByteArray().size + truncatedSuffix.length
    private var count = 0
    private var visited = 0
    private var full = false
    private var truncated = false

    init {
        require(bytes <= byteLimit) { "UI tree metadata exceeds its byte limit" }
    }

    fun visit(inTarget: Boolean): Boolean {
        if (!inTarget || visited >= COMPUTER_USE_MAX_NODES || full) {
            truncated = true
            return false
        }
        visited++
        return true
    }

    fun append(encodedNode: String): Boolean {
        if (full) return false
        val additional = encodedNode.toByteArray().size + if (count == 0) 0 else 1
        if (additional > byteLimit - bytes) {
            truncated = true
            full = true
            return false
        }
        bytes += additional
        count++
        return true
    }

    fun encode(nodes: List<String>): String {
        check(count == nodes.size)
        return nodes.joinToString(
            separator = ",",
            prefix = prefix,
            postfix = if (truncated || bytes == byteLimit) truncatedSuffix else fullSuffix,
        )
    }
}

internal fun AccessibilityNodeInfo.belongsTo(target: ComputerUseWindowTarget): Boolean =
    windowId == target.windowId && packageName?.toString()?.let { it != target.packageName } != true

internal fun JSONObject.putMatchFields(node: AccessibilityNodeInfo): JSONObject =
    put("class_name", node.className?.toString().orEmpty())
        .put("resource_id", node.viewIdResourceName ?: JSONObject.NULL)
        .put("text", node.text?.toString() ?: JSONObject.NULL)
        .put("content_description", node.contentDescription?.toString() ?: JSONObject.NULL)
        .put("clickable", node.isClickable)
        .put("editable", node.isEditable)
        .put("enabled", node.isEnabled)

internal fun JSONObject.matches(node: JSONObject): Boolean {
    fun optionalContains(key: String): Boolean =
        isNull(key) || node.optString(key).contains(optString(key), ignoreCase = true)
    fun optionalBoolean(key: String): Boolean =
        isNull(key) || optBoolean(key) == node.optBoolean(key)
    return optionalContains("text") &&
        optionalContains("content_description") &&
        optionalContains("resource_id") &&
        optionalContains("class_name") &&
        optionalBoolean("clickable") &&
        optionalBoolean("editable") &&
        optionalBoolean("enabled")
}

/** A missing match in an excluded subtree does not establish disappearance. */
internal class ComputerUseNodeWait(
    private val target: ComputerUseWindowTarget,
    private val query: JSONObject,
    private val visible: (AccessibilityNodeInfo) -> Boolean,
) {
    private var found = false
    private var complete = true

    fun observe(node: AccessibilityNodeInfo): Boolean {
        if (found) return false
        if (!node.belongsTo(target)) {
            complete = false
            return false
        }
        if (visible(node)) found = query.matches(JSONObject().putMatchFields(node))
        return !found
    }

    fun satisfied(appears: Boolean): Boolean = if (appears) found else complete && !found
}
