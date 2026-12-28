package com.lingxi.code.conversation

import com.lingxi.code.computeruse.ComputerUseTier
import com.lingxi.code.computeruse.SYSTEM_UI_GLOBAL_ACTIONS
import com.lingxi.code.computeruse.SYSTEM_UI_PACKAGE
import org.json.JSONObject

internal const val ANDROID_COMPUTER_USE_TOOL = "android_use"

/**
 * Extract only the package and minimum tier explicitly requested by the tool.
 * This drives guidance only. It never changes grants or saves the input payload.
 */
internal fun computerUseTargets(tool: String, input: String): Map<String, ComputerUseTier> {
    if (!tool.equals(ANDROID_COMPUTER_USE_TOOL, ignoreCase = true)) return emptyMap()
    val request = runCatching { JSONObject(input) }.getOrNull() ?: return emptyMap()
    return buildMap {
        fun addPackage(value: Any?, tier: ComputerUseTier) {
            if (value is String && value.isNotBlank() && value.length <= 255) put(value, tier)
        }
        fun addNativeTarget(action: JSONObject) {
            when (action.optString("action")) {
                "open_app" -> addPackage(action.opt("package_name"), ComputerUseTier.Full)
                "key" -> if (action.optString("key") in SYSTEM_UI_GLOBAL_ACTIONS) {
                    put(SYSTEM_UI_PACKAGE, ComputerUseTier.Full)
                }
            }
        }
        when (request.optString("action")) {
            "request_access" -> {
                val tier = when (request.optString("tier")) {
                    "full" -> ComputerUseTier.Full
                    "click" -> ComputerUseTier.Click
                    else -> ComputerUseTier.Read
                }
                if (request.opt("include_system_ui") == true) put(SYSTEM_UI_PACKAGE, tier)
                val apps = request.optJSONArray("apps") ?: return@buildMap
                repeat(apps.length().coerceAtMost(20)) { addPackage(apps.opt(it), tier) }
            }
            "batch" -> {
                val steps = request.optJSONArray("actions") ?: return@buildMap
                repeat(steps.length().coerceAtMost(20)) { index ->
                    steps.optJSONObject(index)?.let(::addNativeTarget)
                }
            }
            else -> addNativeTarget(request)
        }
    }
}
