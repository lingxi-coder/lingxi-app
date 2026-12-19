package com.lingxi.code.voice

// Do not pronounce an unfinished URL, code block, or link from a partial response.
// Hold ambiguous punctuation (abbreviations, numbers) for a later boundary.
internal fun firstStableSentence(pending: String): String? {
    for (i in 0 until minOf(pending.length, 256)) {
        val c = pending[i]
        if (c in "`[<~" || c == ':' && pending.getOrNull(i + 1) == '/') return null
        if (i < 5) continue
        val end = c in "。！？!?；;\n" || (i >= 23 && c in "，、,")
        if (end && !(c == ',' && pending[i - 1].isDigit())) return pending.substring(0, i + 1)
        if (c == '.' && pending.getOrNull(i + 1) == ' ' && pending.getOrNull(i + 2)?.isUpperCase() == true) {
            val word = pending.substring(0, i).takeLastWhile { it.isLetter() }
            if (word.length > 3) return pending.substring(0, i + 1)
        }
    }
    return null
}

private val speechCode = Regex("(?s)```.*?(?:```|$)|~~~.*?(?:~~~|$)|`[^`]*(?:`|$)")
private val speechLink = Regex("""\[([^\]]+)]\([^)]*\)""")
private val speechUrl = Regex("""https?://[^\s]+""")

internal fun plainSpeechText(text: String): String = speechCode.replace(text, " ")
    .replace(speechLink, "$1")
    .replace(speechUrl, " ")
    .trim()
