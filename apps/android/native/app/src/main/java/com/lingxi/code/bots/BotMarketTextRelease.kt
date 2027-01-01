package com.lingxi.code.bots

import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.BuildConfig
import com.lingxi.code.account.AccountTokens
import com.lingxi.code.apps.requireBotMarketApiRoot
import com.lingxi.code.market.MarketClient
import com.lingxi.code.project.botMarketIdentifier
import com.lingxi.code.safety.SharingConsent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import kotlin.coroutines.coroutineContext

/** The market hashes sorted objects, compact arrays and unescaped solidus characters.
 * Android JSONObject.quote escapes slashes, so its byte representation is not interchangeable.
 */
internal fun botCanonical(value: Any, depth: Int = 0): String {
    require(depth < 10)
    return when (value) {
        is JSONObject -> value.keys().asSequence().sorted().joinToString(",", "{", "}") {
            botCanonical(it, depth + 1) + ":" + botCanonical(value.get(it), depth + 1)
        }
        is JSONArray -> (0 until value.length()).joinToString(",", "[", "]") { botCanonical(value.get(it), depth + 1) }
        is String -> buildString {
            append('"')
            for (character in value) when (character) {
                '"', '\\' -> append('\\').append(character)
                '\t' -> append("\\t")
                '\r' -> append("\\r")
                '\n' -> append("\\n")
                '\b' -> append("\\b")
                '\u000c' -> append("\\f")
                else -> if (character.code < 32) append("\\u" + character.code.toString(16).padStart(4, '0')) else append(character)
            }
            append('"')
        }
        is Int, is Long, is Boolean -> value.toString()
        else -> error("Unsupported market value")
    }
}

internal suspend fun loadBotRelease(
    user: FirebaseUser, listing: String, pinned: String?, installedVersion: String? = null,
): VerifiedBotRelease? = withContext(Dispatchers.IO) {
    val auth = FirebaseAuth.getInstance()
    val client = MarketClient(requireBotMarketApiRoot(BuildConfig.BOT_MARKET_API_ROOT))
    require(listing.matches(botMarketIdentifier))
    val token = checkNotNull(AccountTokens.token(auth, user))
    suspend fun authorized(): String {
        coroutineContext.ensureActive()
        check(auth.currentUser === user && SharingConsent.acceptedTerms())
        return token
    }
    val info = client.authenticatedRequest("/bots/$listing", authorized()).getJSONObject("data")
    check(info.get("id") == listing && info.get("resourceKind") == "bot")
    val version = pinned ?: info.getJSONObject("currentVersion").get("id") as String
    require(version.matches(botMarketIdentifier))
    if (version == installedVersion) {
        authorized()
        return@withContext null
    }
    val release = client.authenticatedRequest("/bots/$listing/versions/$version", authorized()).getJSONObject("data")
    val verified = checkedBotRelease(listing, version, info.get("summary") as String, release)
    val bytes = client.botArchive(listing, version, verified.size, authorized())
    authorized()
    val reviewed = verified.verify(bytes)
    authorized()
    reviewed
}
