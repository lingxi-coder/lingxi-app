package com.lingxi.code.teams

import org.json.JSONObject

private val formFieldId = Regex("[A-Za-z_][A-Za-z0-9_]{0,63}")
private val reservedFieldIds = setOf("__proto__", "prototype", "constructor", "_record", "_revision", "_schemaVersion", "_partition")
private val scalarTypes = setOf("string", "integer", "number", "boolean")
private val decimal = Regex("[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
private const val maxExactInteger = 9_007_199_254_740_991L

internal data class CardField(val id: String, val label: String, val type: String) {
    fun parse(input: String): Any? = when (type) {
        "string" -> input.takeIf { it.isNotBlank() }
        "boolean" -> input.toBooleanStrictOrNull()
        "integer" -> input.trim().toLongOrNull()?.takeIf { it in -maxExactInteger..maxExactInteger }
        "number" -> input.trim().takeIf(decimal::matches)?.toDoubleOrNull()?.takeIf { it.isFinite() }
        else -> null
    }

    fun initial(value: Any?): String? = when (type) {
        "string" -> value as? String
        "boolean" -> (value as? Boolean)?.toString()
        "number" -> (value as? Number)?.takeIf { it.toDouble().isFinite() }?.toString()
        "integer" -> (value as? Number)?.takeIf {
            it.toLong() in -maxExactInteger..maxExactInteger && it.toLong().toDouble() == it.toDouble()
        }?.toLong()?.toString()
        else -> null
    }
}

/** Only the authorized host read supplies the schema and existing values. An empty
 * boolean is unanswered, not false. Preserve invalid in-progress input locally. */
internal class CardForm private constructor(
    val fields: List<CardField>, private val initial: Map<String, String>, val inputs: Map<String, String>,
) {
    companion object {
        fun from(read: JSONObject, previous: JSONObject?): CardForm {
            fun invalid(): Nothing = throw TeamMessageFailure("INVALID_DATA_REQUEST")
            val raw = read.optJSONArray("formFields") ?: invalid()
            if (raw.length() !in 1..32) invalid()
            val values = linkedMapOf<String, String>()
            val fields = List(raw.length()) { index ->
                val entry = raw.optJSONObject(index) ?: invalid()
                val id = entry.opt("id") as? String ?: invalid()
                val label = entry.opt("label") as? String ?: invalid()
                val type = entry.opt("type") as? String ?: invalid()
                if (!formFieldId.matches(id) || id in values || id in reservedFieldIds || label.isBlank() || label.length > 120 ||
                    type !in scalarTypes) invalid()
                val field = CardField(id, label, type)
                if (previous != null) values[id] = field.initial(previous.opt(id)) ?: invalid()
                else values[id] = ""
                field
            }
            return CardForm(fields, if (previous == null) emptyMap() else values, values)
        }
    }

    fun update(id: String, value: String): CardForm {
        require(id in inputs)
        return CardForm(fields, initial, inputs + (id to value))
    }

    fun changes(): JSONObject? {
        val updates = JSONObject()
        for (field in fields) {
            val value = field.parse(inputs.getValue(field.id)) ?: return null
            if (value != initial[field.id]?.let(field::parse)) updates.put(field.id, value)
        }
        return updates.takeIf { it.length() > 0 }
    }

    /** Reapply edited fields only. Concurrent changes to other columns remain visible and untouched. */
    fun rebase(previous: CardForm): CardForm {
        if (fields != previous.fields) throw TeamMessageFailure("DATA_SHARE_CHANGED")
        val edits = previous.changes() ?: throw TeamMessageFailure("INVALID_DATA_REQUEST")
        return CardForm(fields, initial, inputs + previous.inputs.filterKeys(edits::has))
    }
}
