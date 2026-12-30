package com.lingxi.code.voice

import android.content.Context

/** The same device preference as Desktop. Snapshot once per listening turn. */
internal object VoiceInputLimit {
    val options = listOf(15, 30, 60, 120, 180, 300, 600)
    private const val KEY = "audioDurationSeconds"

    fun normalized(value: Int) = value.takeIf { it in options } ?: options.last()

    private fun preferences(context: Context) =
        context.getSharedPreferences("conversation", Context.MODE_PRIVATE)

    fun seconds(context: Context): Int = normalized(preferences(context).getInt(KEY, options.last()))

    fun save(context: Context, seconds: Int) {
        preferences(context).edit().putInt(KEY, normalized(seconds)).apply()
    }
}
