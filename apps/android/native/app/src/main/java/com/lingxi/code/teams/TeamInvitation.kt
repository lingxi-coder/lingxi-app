package com.lingxi.code.teams

import java.net.URI
import java.net.URLDecoder

object TeamInvitation {
    private val pattern = Regex("^[A-Za-z0-9_-]{32}$")
    fun code(input: String, origin: String = TEAMS_API_ROOT): String? {
        val value = input.trim()
        if (pattern.matches(value)) return value
        return runCatching {
            val uri = URI(value)
            require(uri.userInfo == null && uri.rawFragment == null && (uri.scheme == "https" || uri.port == -1))
            require((uri.scheme == "lingxi" && uri.host == "team" && uri.path == "/join") ||
                (uri.scheme == "https" && uri.rawAuthority == URI(origin).rawAuthority && uri.path in setOf("/open/team/join", "/teams/join")))
            val pairs = requireNotNull(uri.rawQuery).split('&')
            require(pairs.size == 1)
            val parts = pairs.single().split('=', limit = 2)
            require(parts.size == 2 && URLDecoder.decode(parts[0], "UTF-8") == "code")
            URLDecoder.decode(parts[1], "UTF-8").also { require(pattern.matches(it)) }
        }.getOrNull()
    }
    fun link(code: String, origin: String = TEAMS_API_ROOT): String { require(pattern.matches(code)); return "$origin/open/team/join?code=$code" }
}
