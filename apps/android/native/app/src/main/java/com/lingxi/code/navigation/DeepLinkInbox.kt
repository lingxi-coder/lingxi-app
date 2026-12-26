package com.lingxi.code.navigation

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import com.lingxi.code.conversation.ConversationLaunchRequest
import com.lingxi.code.model.SessionMode
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject

/** One persisted, bounded FIFO for cold starts, warm intents and configuration changes. */
class DeepLinkInbox(private val saved: SavedStateHandle) : ViewModel() {
    enum class Delivery { ACCEPTED, INVALID, UNAVAILABLE, FULL }

    private val mutable = MutableStateFlow(saved.get<ArrayList<String>>("deepLinks")?.filter { rejection(it) == null }.orEmpty().take(CAPACITY))
    val links = mutable.asStateFlow()
    private val epoch = MutableStateFlow(0L)
    val ownerEpoch = epoch.asStateFlow()
    private val pending = MutableStateFlow(saved.get<String>("conversationLink")?.let(::decodeConversation))
    val conversation = pending.asStateFlow()

    // One owner for the entire FIFO. Rotate before admitting or replaying any
    // links, including after a configuration change or saved state restore.
    fun bindOwner(uid: String?) {
        val owner = uid?.let { "user:$it" } ?: "guest"
        if (saved.get<String>("linkOwner") == owner) return
        saved["linkOwner"] = owner
        epoch.value++
        update(emptyList())
        setConversation(null)
        // Keep lastLinkIntent so restoring the Activity can't re-enqueue an old launch.
    }

    fun setConversation(request: ConversationLaunchRequest?) {
        saved["conversationLink"] = request?.let {
            JSONObject().put("id", it.sessionId).put("turn", it.turnId)
                .put("workspace", it.workspaceKey).put("mode", it.sessionMode.name)
                .put("generation", it.runtimeGeneration).put("path", it.transcriptPath).toString()
        }
        pending.value = request
    }

    fun completeConversation(request: ConversationLaunchRequest) {
        if (request == pending.value) setConversation(null)
    }

    private fun decodeConversation(raw: String) = runCatching {
        val json = JSONObject(raw)
        fun optional(key: String) = json.opt(key) as? String
        ConversationLaunchRequest(json.getString("id"), (json.opt("turn") as? Number)?.toLong(),
            optional("workspace"), SessionMode.valueOf(json.getString("mode")),
            optional("generation"), optional("path"))
    }.getOrNull()
    fun deliver(raw: String, restoringActivity: Boolean = false): Delivery {
        rejection(raw)?.let { return it }
        if (restoringActivity && saved.get<String>("lastLinkIntent") == raw) return Delivery.ACCEPTED
        if (!enqueueSupported(raw)) return Delivery.FULL
        saved["lastLinkIntent"] = raw
        return Delivery.ACCEPTED
    }
    fun enqueue(raw: String?): Boolean = raw != null && rejection(raw) == null && enqueueSupported(raw)

    private fun enqueueSupported(raw: String): Boolean {
        if (raw in mutable.value) return true
        if (mutable.value.size >= CAPACITY) return false
        update(mutable.value + raw)
        return true
    }
    fun next(readiness: DeepLinkReadiness): String? {
        val first = mutable.value.firstOrNull() ?: return null
        val link = DeepLink.parse(first) ?: return null
        val independent = link.route.startsWith("team/") || link.route.startsWith("friend/") ||
            link.route.startsWith("market/bot/") || (link.route == "settings/im-channels" && link.params.isEmpty())
        return first.takeIf { readiness.canNavigate || (independent && readiness.foreground && readiness.onboardingComplete && !readiness.blockingSurfaceOpen) }
    }
    fun complete(raw: String) {
        if (mutable.value.firstOrNull() == raw) update(mutable.value.drop(1))
    }
    private fun rejection(raw: String): Delivery? {
        val link = DeepLink.parse(raw) ?: return Delivery.INVALID
        return if (com.lingxi.code.distribution.allowsRoute(link.route)) null else Delivery.UNAVAILABLE
    }

    private fun update(value: List<String>) {
        saved["deepLinks"] = ArrayList(value)
        mutable.value = value
    }
    companion object { const val CAPACITY = 16 }
}

data class DeepLinkReadiness(
    val foreground: Boolean,
    val onboardingComplete: Boolean,
    val sourceBound: Boolean,
    val engineBusy: Boolean,
    val blockingSurfaceOpen: Boolean,
) {
    val canNavigate: Boolean get() = foreground && onboardingComplete && sourceBound && !engineBusy && !blockingSurfaceOpen
}
