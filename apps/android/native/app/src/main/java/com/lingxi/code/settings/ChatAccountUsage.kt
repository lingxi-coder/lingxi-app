package com.lingxi.code.settings

import com.lingxi.code.bindings.client.AccountUsageRowDto

internal data class ChatAccountUsage(val tokens: ULong, val nanoUsd: ULong)

/** Cost updates replace the cumulative snapshot. Only sum across matching models. */
internal fun ProviderAccountRow.chatUsage(rows: List<AccountUsageRowDto>): ChatAccountUsage? {
    val matches = rows.filter { row ->
        val key = row.attribution ?: return@filter false
        key.providerId == providerId && key.authKind == authKind && key.accountId == accountId &&
            key.identityGeneration == identityGeneration.toULong()
    }
    if (matches.isEmpty()) return null
    return ChatAccountUsage(
        tokens = matches.sumOf {
            it.inputTokens + it.cacheReadInputTokens + it.cacheCreationInputTokens + it.outputTokens + it.reasoningTokens
        },
        nanoUsd = matches.sumOf { it.totalNanoUsd },
    )
}
