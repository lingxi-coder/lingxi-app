package com.lingxi.code.settings

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.json.JSONObject
import org.json.JSONArray

/** A refresh may update pristine drafts, but never overwrites an unsaved user edit. */
internal class SettingsValueDraft(initial: String) {
    private var text by mutableStateOf(initial)
    private var structured by mutableStateOf<JSONObject?>(null)
    private val changedProfiles = mutableSetOf<String>()
    private var baselineProviders: JSONObject? = null
    val value: String get() = structured?.toString() ?: text
    var baseline by mutableStateOf(initial)
        private set
    var externalChange by mutableStateOf(false)
        private set
    var dirty by mutableStateOf(false)
        private set

    fun edit(next: String) {
        structured = null
        text = next
        dirty = !sameJson(next, baseline)
    }

    // The layer JSON is parsed once by the settings page. Treat every shared
    // subtree as immutable and replace only the edited path on each keystroke.
    fun providers(original: JSONObject?): JSONObject {
        structured?.let { return it }
        return original ?: JSONObject()
    }

    fun editProvider(original: JSONObject?, profile: String, next: JSONObject?) {
        if (structured == null) baselineProviders = original
        val root = (structured ?: original)?.shallowCopy() ?: JSONObject()
        if (next == null) root.remove(profile) else root.put(profile, next)
        structured = root
        if (jsonEquivalent(baselineProviders?.opt(profile), next)) changedProfiles.remove(profile)
        else changedProfiles.add(profile)
        dirty = baselineProviders == null || changedProfiles.isNotEmpty()
    }

    fun observe(next: String) {
        if (!dirty || sameJson(value, next)) reset(next)
        else externalChange = !sameJson(next, baseline)
    }

    fun reset(next: String) {
        changedProfiles.clear()
        baselineProviders = null
        structured = null
        text = next
        baseline = next
        externalChange = false
        dirty = false
    }
}

internal fun JSONObject.shallowCopy() = JSONObject(this, keys().asSequence().toList().toTypedArray())

internal fun JSONArray.replacingModel(index: Int, id: String): JSONArray {
    val model = optJSONObject(index)?.shallowCopy() ?: JSONObject()
    val result = JSONArray()
    for (i in 0 until length()) result.put(get(i))
    return result.put(index, model.put("id", id))
}

private fun sameJson(a: String, b: String): Boolean = runCatching {
    jsonEquivalent(JSONObject("{\"value\":$a}").opt("value"),JSONObject("{\"value\":$b}").opt("value"))
}.getOrDefault(a == b)
