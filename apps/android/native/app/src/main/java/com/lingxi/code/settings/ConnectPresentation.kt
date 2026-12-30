package com.lingxi.code.settings

import com.lingxi.code.R

internal fun ConnectChannel.matchesSearch(query: String): Boolean {
    val term = query.trim()
    return label.contains(term, ignoreCase = true) || id.contains(term, ignoreCase = true)
}

internal val ConnectChannel.monogram: String
    get() = when (id) {
        "fakechat" -> "FC"
        "weixin" -> "WX"
        "telegram" -> "TG"
        "slack" -> "SL"
        "discord" -> "DC"
        "imessage" -> "iM"
        "wecom" -> "WC"
        "feishu" -> "FS"
        "lark" -> "LK"
        "dingtalk" -> "DT"
        "whatsapp" -> "WA"
        "messenger" -> "MS"
        "instagram" -> "IG"
        "line" -> "LN"
        "viber" -> "VB"
        "matrix" -> "MX"
        "zulip" -> "ZU"
        else -> label.take(2).uppercase()
    }

internal data class ConnectFieldGroup(val label: Int?, val fields: List<String>)

internal fun ConnectChannel.fieldGroups(): List<ConnectFieldGroup> {
    if (fields.size < 4) return listOf(ConnectFieldGroup(null, fields))
    val (access, rest) = fields.partition { it == "ALLOW" || it == "ROOMS" }
    val (connection, identity) = rest.partition { it == "SERVER" || it == "PORT" || it == "GRAPH_VERSION" }
    return listOf(
        ConnectFieldGroup(R.string.connect_section_access, access),
        ConnectFieldGroup(R.string.connect_section_identity, identity),
        ConnectFieldGroup(R.string.connect_section_connection, connection),
    ).filter { it.fields.isNotEmpty() }
}

// Format examples only. Never supply a sample credential or copy an example into a draft.
internal fun ConnectChannel.example(field: String): String? = when (field) {
    "ALLOW" -> when (id) {
        "telegram", "discord", "zulip" -> "123456789, 987654321"
        "matrix" -> "@alex:example.org"
        "imessage" -> "+12025550123, alex@example.org"
        "slack" -> "U0123456789"
        else -> senderHint.takeIf { it.isNotBlank() }
    }
    "ROOMS" -> "!room:example.org"
    "USER" -> "@bot:example.org"
    "SERVER" -> "https://$id.example.org"
    "EMAIL" -> "bot@example.org"
    "PORT" -> "8787"
    "GRAPH_VERSION" -> "v23.0"
    "APP_ID" -> if (id == "feishu" || id == "lark") "cli_0123456789abcdef" else null
    "PHONE_ID", "PAGE_ID", "ACCOUNT_ID" -> "123456789012345"
    else -> null
}
