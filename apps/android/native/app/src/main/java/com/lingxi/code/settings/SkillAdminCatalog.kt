package com.lingxi.code.settings

import com.lingxi.code.distribution
import org.json.JSONObject

/** Keep native administration targets and model-visible guest paths distinct. */
internal data class SkillAdminCatalog(
    val entries: List<Entry>,
    val trash: List<JSONObject>,
) {
    data class Entry(
        val id: String,
        val name: String,
        val source: String,
        val modelDirectory: String?,
        val description: String?,
        val whenToUse: String?,
    )

    fun matching(link: String, scope: String?): List<Entry> = entries.filter {
        (scope == null || it.source == scope) && (it.id == link || it.name == link)
    }

    companion object {
        fun parse(json: String?): SkillAdminCatalog? {
            if (json == null) return null
            return runCatching {
                val root = JSONObject(json)
                val rows = root.getJSONArray("entries")
                val entries = buildList {
                    for (index in 0 until rows.length()) {
                        val row = rows.getJSONObject(index)
                        val id = row.get("id") as String
                        val name = row.get("name") as String
                        val source = row.get("source") as String
                        if (!distribution.allowsExtension(id) || !distribution.allowsExtension(name)) continue
                        add(Entry(id, name, source, row.opt("modelDirectory") as? String,
                            row.opt("description") as? String, row.opt("whenToUse") as? String))
                    }
                }
                val trash = root.getJSONArray("trash")
                SkillAdminCatalog(entries, List(trash.length()) { trash.getJSONObject(it) })
            }.getOrNull()
        }
    }
}
