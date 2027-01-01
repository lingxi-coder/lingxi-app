package com.lingxi.code.tabs

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import com.lingxi.code.R
import com.lingxi.code.friends.FriendLink
import com.lingxi.code.model.SessionMode
import com.lingxi.code.settings.SettingsRoutes
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow

/** Stable keys for saved navigation state and routes. */
enum class AppTab(val key: String, @StringRes val titleRes: Int) {
    Chat("chat", R.string.session_mode_chat),
    Code("code", R.string.session_mode_code),
    Cron("cron", R.string.settings_title_cron),
    Notifications("notifications", R.string.notifications_title),
    Bots("bots", R.string.local_bot_title),
    Teams("teams", R.string.teams_title),
    Messages("messages", R.string.inbox_title),
    Friends("friends", R.string.friends_title),
    Settings("settings", R.string.settings_title_main);

    /** The sessions this section lists, for the two sections that list sessions. */
    val mode: SessionMode? get() = when (this) {
        Chat -> SessionMode.Chat
        Code -> SessionMode.Code
        else -> null
    }

    val usesLocalHost get() = mode != null || this == Cron

    companion object {
        fun of(mode: SessionMode): AppTab = if (mode == SessionMode.Chat) Chat else Code
        fun fromKey(key: String?): AppTab? = entries.firstOrNull { it.key == key }
    }
}

/** The drawer's groups. Settings and Notifications are in its footer. */
enum class AppTabGroup(@StringRes val titleRes: Int, val tabs: List<AppTab>) {
    Ai(R.string.drawer_group_ai, listOf(AppTab.Chat, AppTab.Code, AppTab.Cron)),
    Contacts(R.string.drawer_group_contacts, listOf(AppTab.Messages, AppTab.Friends, AppTab.Teams)),
    Devices(R.string.drawer_group_devices, listOf(AppTab.Bots)),
}

/** Content has room for the feature’s own list/detail panes. */
val LocalWideLayout = staticCompositionLocalOf { false }

/** What a screen can ask of the shell; implemented by [TabShellState], read through [LocalTabHost]. */
interface TabHost {
    /** Programmatic selection (a closer that used to dismiss an overlay). A tap on the bar goes through the shell. */
    fun select(tab: AppTab)

    /**
     * The Jump API of section 5: select Settings, replace its stack with [route] (the root for
     * [SettingsRoutes.MAIN]) and remember [origin] (the caller's tab) so that Back returns there.
     */
    fun openSettings(route: String = SettingsRoutes.MAIN, origin: AppTab? = null)

    /** Pushed screens above [tab]'s root; 0 = on the root. The bar is only shown on roots. */
    fun reportDepth(tab: AppTab, depth: Int)

    /** Open a friend link in Friends or an inbox conversation in Messages. */
    fun requestFriends(link: FriendLink)
}

val LocalTabHost = staticCompositionLocalOf<TabHost> { error("TabHost not provided") }

/** A request to land on a Settings page; the Settings body consumes it once through `onJumpHandled(id)`. */
data class SettingsJump(val id: Long, val route: String, val origin: AppTab?)

/** A request to open a computer, or one of its sessions, in the Bots tab; consumed once through `onRequestHandled(id)`. */
data class BotsRequest(val id: Long, val hostId: String, val sessionId: String?)

/** Only identifiers cross into the local session host. A null session starts a new conversation. */
internal data class PersonalBotRequest(
    val id: Long,
    val projectId: String,
    val sessionId: String?,
    val schedule: Boolean,
    val scheduleTaskId: String? = null,
    val workspace: com.lingxi.code.bots.BotChatFolder? = null,
)

/** Only inbox rows and notifications carry the expected pair team. Keep Back in their own section. */
data class FriendsRequest(val id: Long, val link: FriendLink) {
    val tab: AppTab get() = if (link is FriendLink.Chat && link.expectedTeam != null) AppTab.Messages else AppTab.Friends
}

/** The user tapped the already selected tab; [depth] is how many screens were pushed on it at that moment. */
data class TabReselect(val tab: AppTab, val depth: Int)

/** Re-tap events of the shell; the default is a flow that never emits (a screen hosted outside the shell). */
val LocalTabReselects = staticCompositionLocalOf<Flow<TabReselect>> { emptyFlow() }

/**
 * Runs [action] when the user taps [tab] while it is already selected: pop to the root when [depth] > 0,
 * otherwise scroll to the top (Bots / Teams / Friends / Settings). Section 2.3.
 */
@Composable
fun OnTabReselected(tab: AppTab, action: (depth: Int) -> Unit) {
    val reselects = LocalTabReselects.current
    val latest = rememberUpdatedState(action)
    LaunchedEffect(reselects, tab) {
        reselects.collect { if (it.tab == tab) latest.value(it.depth) }
    }
}
