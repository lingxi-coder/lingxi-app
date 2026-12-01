package com.lingxi.code.conversation

import android.content.Context
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer

/** All in-app attachment players share focus, including a request that is still opening. */
internal object MediaPlaybackFocus {
    private var owner: Any? = null
    private var player: Player? = null

    fun claim(next: Any, playing: Player? = null) {
        if (owner !== next || (playing != null && player !== playing)) {
            val previous = player
            owner = next
            player = playing
            if (previous !== playing) previous?.pause()
        }
    }

    fun detach(candidate: Any, released: Player) {
        if (owns(candidate) && player === released) player = null
    }

    fun owns(candidate: Any) = owner === candidate

    fun release(candidate: Any) {
        if (owns(candidate)) pause()
    }

    fun pause() {
        val previous = player
        owner = null
        player = null
        previous?.pause()
    }

    fun listen(candidate: Any, player: Player): Player.Listener = object : Player.Listener {
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (!playWhenReady) return
            if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST || owns(candidate)) claim(candidate, player)
            else player.pause()
        }
    }

    fun player(context: Context, voice: Boolean = false): ExoPlayer = ExoPlayer.Builder(context.applicationContext)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA)
            .setContentType(if (voice) C.AUDIO_CONTENT_TYPE_SPEECH else C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
        .setHandleAudioBecomingNoisy(true)
        .build()
}
