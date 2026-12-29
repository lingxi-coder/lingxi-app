package com.lingxi.code.apps

/** The single character of an app's cover, like the market's own covers. */
internal fun appInitial(name: String): String {
    val trimmed = name.trim()
    if (trimmed.isEmpty()) return "?"
    return String(Character.toChars(trimmed.codePointAt(0))).uppercase()
}
