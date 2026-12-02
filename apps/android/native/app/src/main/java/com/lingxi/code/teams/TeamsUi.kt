package com.lingxi.code.teams

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.text.format.DateFormat
import androidx.annotation.StringRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.graphics.vector.ImageVector
import com.lingxi.code.R
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Test tags of the Teams tab (this slice owns them; the shell only owns the four tab tags). */
internal object TeamsTags {
    const val ROOT = "teams.root"
    const val SIGN_IN = "teams.signin"
    const val LOADING = "teams.loading"
    const val LOAD_FAILED = "teams.loadFailed"
    const val EMPTY = "teams.empty"
    const val TEAM_CHIP = "teams.teamChip"
    const val SEARCH = "teams.search"
    const val SEARCH_FIELD = "teams.searchField"
    const val NEW = "teams.new"
    const val OFFLINE = "teams.offline"
    const val ERROR = "teams.error"
    const val INVALID_DATA = "teams.invalidData"
    const val LIST = "teams.list"
    const val NO_CONVERSATIONS = "teams.noConversations"
    const val NO_MATCHES = "teams.noMatches"
    const val CONVERSATION = "teams.conversation"
    const val STREAM = "teams.stream"
    const val COMPOSER_FIELD = "teams.composer"
    const val SEND = "teams.send"
    const val BACK = "teams.back"
    const val INFO = "teams.info"
    const val SHARE_LINK = "teams.shareLink"
    const val PILL = "teams.pill"
    const val UNREAD_DIVIDER = "teams.unreadDivider"
    const val COMPOSER_LOCK = "teams.composerLock"
    const val ASK_BOT = "teams.askBot"
    const val ATTACH = "teams.attach"
    const val VOICE = "teams.voice"
    const val LISTENING = "teams.listening"
    const val DRAFT_FILES = "teams.composer.files"
    const val REFUSED_FILES = "teams.composer.files.refused"
    const val SHEET = "teams.sheet"
    const val INVITE_FRIENDS = "teams.inviteFriends"
    fun section(id: String) = "teams.section.$id"
    fun row(id: String) = "teams.row.$id"
    fun message(id: String) = "teams.message.$id"
    fun runCard(trigger: String) = "teams.run.$trigger"
    fun addFriend(uid: String) = "teams.addFriend.$uid"
    fun memberActions(uid: String) = "teams.member.actions.$uid"
}

/** The words of the conversation list, from resources for the UI language (the two separators are code constants). */
@Composable
internal fun rememberTeamsListStrings(): TeamsListStrings {
    val chinese = TeamsListStrings.isChinese(LocalConfiguration.current.locales[0].toLanguageTag())
    return TeamsListStrings(
        channel = stringResource(R.string.teams_conversation_channel), directMessage = stringResource(R.string.teams_label_direct),
        group = stringResource(R.string.teams_conversation_group), member = stringResource(R.string.teams_member),
        you = stringResource(R.string.teams_preview_you), bot = stringResource(R.string.teams_bot_tag), noMessages = stringResource(R.string.teams_preview_none),
        recalled = stringResource(R.string.teams_message_recalled), nonText = stringResource(R.string.teams_preview_non_text),
        listSeparator = if (chinese) TeamsListStrings.ZH_LIST_SEPARATOR else ", ",
        authorSeparator = if (chinese) TeamsListStrings.ZH_AUTHOR_SEPARATOR else ": ",
    )
}

/** Error code (HTTP or local) to text (SPEC-mobile-team-bot-ui section 6.7). */
@StringRes
internal fun teamsErrorRes(code: String): Int = when {
    // Files in a message: why one was not taken, could not be uploaded or cannot be opened.
    code == "ATTACHMENT_TYPE" || code == "UPLOAD_TYPE_MISMATCH" -> R.string.teams_file_error_type
    code == "ATTACHMENT_EMPTY" -> R.string.teams_file_error_empty
    code == "ATTACHMENT_VOICE_FORMAT" -> R.string.teams_file_error_voice_format
    code == "ATTACHMENT_TOO_LARGE" -> R.string.teams_file_error_too_large
    code == "ATTACHMENT_COUNT" -> R.string.teams_file_error_count
    code == "ATTACHMENT_TOTAL" || code == "ATTACHMENT_LIMIT" -> R.string.teams_file_error_total
    code == "UPLOAD_QUOTA_EXCEEDED" -> R.string.teams_file_error_quota
    code == "UPLOAD_EXPIRED" -> R.string.teams_file_error_expired
    code in setOf("UPLOAD_DIGEST_MISMATCH", "UPLOAD_INCOMPLETE", "UPLOAD_PART_INVALID", "UPLOAD_FAILED") -> R.string.teams_file_error_incomplete
    code in setOf("UPLOAD_REQUIRED", "UPLOAD_SEALED", "UPLOAD_ID_CONFLICT", "ATTACHMENT_REQUIRED") -> R.string.teams_file_error_unsendable
    code == "ATTACHMENT_REVOKED" -> R.string.teams_file_error_revoked
    code == "ATTACHMENT_DAMAGED" -> R.string.teams_file_error_damaged
    code == "ATTACHMENT_UNREADABLE" -> R.string.teams_file_error_unreadable
    code == "INVALID_DATA" || code == "INVALID_MESSAGE_SNAPSHOT" -> R.string.teams_error_invalid_data
    code in setOf("MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED") -> R.string.teams_stale_error
    code == "TEAM_MEMBER_HAS_BOTS" -> R.string.teams_remove_member_bots
    code == "TEAM_LEAVE_HAS_BOTS" -> R.string.teams_leave_team_bots
    code == "DUTIES_CHANGED" -> R.string.teams_settings_duties_changed
    code == "STALE_CHANNEL_MEMBERSHIP" -> R.string.teams_settings_channel_membership_changed
    code == "TEAM_MEMBERSHIP_CLEANUP_PENDING" -> R.string.teams_settings_membership_cleanup_pending
    code in setOf("CHANNEL_MODE_CHANGED", "CHANNEL_POST_REQUIRED") -> R.string.teams_settings_channel_mode_changed
    code == "CHANNEL_POSTING_DENIED" -> R.string.teams_settings_channel_posting_denied
    code.contains("STORAGE") -> R.string.teams_messages_storage_error
    code == "MENTION_TARGET_REQUIRED" -> R.string.teams_error_mention_target
    code in setOf("BOT_USE_REQUIRED", "INVALID_BOT_TARGET", "BOT_PARTICIPANT_REQUIRED", "BOT_SELECTION_STALE", "CONVERSATION_POLICY_REQUIRED", "ARTIFACT_READ_REQUIRED", "GRANT_READ_REQUIRED", "INPUT_GRANT_REQUIRED") -> R.string.teams_error_bot_access_changed
    code == "BOT_MAINTAINER_CHANGED" -> R.string.teams_composer_lock_bot_handed_over
    code == "BOT_STATUS_UNVERIFIED" -> R.string.teams_composer_lock_bot_unverified
    code == "HOST_UNAVAILABLE" -> R.string.services_error_host_unavailable
    code == "REQUEST_QUOTA_EXCEEDED" -> R.string.teams_error_request_quota
    code == "MESSAGE_LISTENER_FAILED" -> R.string.teams_error_sync_failed
    code in setOf("MESSAGE_RECALLED", "MESSAGE_ID_CONFLICT", "MESSAGE_AUTHOR_REQUIRED", "PARTICIPANT_REQUIRED", "CONVERSATION_REJECTED", "INVALID_INPUT",
        "WAIT_REQUIRED", "WAIT_RECIPIENT_REQUIRED", "WAIT_CLOSED", "WAIT_KIND_MISMATCH", "TASK_REVOKED") -> R.string.teams_message_failed
    code == "LIST_REQUIRED" || code == "SHARED_LIST_UNSUPPORTED" -> R.string.teams_error_list_unavailable
    code == "LIST_LIMIT" -> R.string.teams_error_list_full
    code == "LIST_REVISION_CONFLICT" || code == "LIST_ITEM_REQUIRED" -> R.string.teams_list_moved
    code == "BOT_SCOPE_REVISION_CONFLICT" -> R.string.teams_error_scope_conflict
    code == "SCOPE_NOT_PUBLISHED" -> R.string.teams_error_scope_not_published
    code == "ARTIFACT_REVISION_CONFLICT" -> R.string.teams_error_doc_conflict
    code == "ARTIFACT_UNCHANGED" -> R.string.teams_error_doc_unchanged
    code == "ARTIFACT_REVISION_LIMIT" -> R.string.teams_error_doc_limit
    code == "ARTIFACT_REVISION_REQUIRED" -> R.string.teams_error_doc_revision
    code == "INVITE_UNAVAILABLE" -> R.string.teams_invite_error
    else -> R.string.teams_error
}

@Composable
internal fun teamRoleLabel(role: String): String = stringResource(
    when (role) { "owner" -> R.string.teams_owner; "admin" -> R.string.teams_admin; else -> R.string.teams_member },
)

/** Puts text on the system clipboard as plain text (the Compose clipboard manager this replaces is deprecated). */
@Composable
internal fun rememberCopyToClipboard(label: String): (String) -> Unit {
    val context = LocalContext.current
    return remember(context, label) {
        { text: String -> (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(label, text)) }
    }
}

/** The wall clock as state, refreshed every [periodMs]; read `.value` only where it is needed so little recomposes. */
@Composable
internal fun rememberNowState(periodMs: Long): State<Long> {
    val now = remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(periodMs) { while (true) { delay(periodMs); now.longValue = System.currentTimeMillis() } }
    return now
}

/** The wall clock, refreshed every [periodMs] so "today" and list times stay right while the screen is open. */
@Composable
internal fun rememberNowMs(periodMs: Long = 30_000L): Long = rememberNowState(periodMs).value

/** The list's time column: clock today, "Yesterday", short weekday, then the date; blank without a time. */
@Composable
internal fun listTimeText(atMs: Long?, nowMs: Long): String {
    val zone = remember { ZoneId.systemDefault() }
    val locale = LocalConfiguration.current.locales[0]
    val yesterday = stringResource(R.string.session_relative_yesterday)
    return when (val kind = TeamsStreamLogic.listTimeKind(atMs, nowMs, zone)) {
        ListTimeKind.None -> ""
        ListTimeKind.Clock -> TeamsStreamLogic.formatClock(atMs, zone, locale)
        ListTimeKind.Yesterday -> yesterday
        ListTimeKind.Weekday -> formatDate(atMs!!, zone, locale, "EEE")
        ListTimeKind.DateThisYear, ListTimeKind.DateOtherYear -> formatDate(atMs!!, zone, locale, if (kind == ListTimeKind.DateThisYear) "MMMd" else "yMMMd")
    }
}

/** The date separator's text: "Today", "Yesterday", or weekday + month + day (+ year). */
@Composable
internal fun dayLabelText(kind: DayKind, atMs: Long): String {
    val zone = remember { ZoneId.systemDefault() }
    val locale = LocalConfiguration.current.locales[0]
    val today = stringResource(R.string.drawer_recents_today)
    val yesterday = stringResource(R.string.session_relative_yesterday)
    return when (kind) {
        DayKind.Today -> today
        DayKind.Yesterday -> yesterday
        DayKind.DateThisYear -> formatDate(atMs, zone, locale, "EEEEMMMMd")
        DayKind.DateOtherYear -> formatDate(atMs, zone, locale, "EEEEMMMMdy")
    }
}

internal fun formatDate(atMs: Long, zone: ZoneId, locale: Locale, skeleton: String): String =
    DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, skeleton), locale).withZone(zone).format(Instant.ofEpochMilli(atMs))

@Composable
internal fun TeamsConnectionMenu(error: String?, offline: Boolean, onReconnect: () -> Unit, onMarkRead: (() -> Unit)? = null) {
    if (error == null && !offline && onMarkRead == null) return
    val status = error?.let { stringResource(teamsErrorRes(it)) }
        ?: if (offline) stringResource(R.string.teams_offline_title) else null
    var open by remember { mutableStateOf(false) }
    val tag = when {
        error != null -> Modifier.testTag(TeamsTags.ERROR)
        offline -> Modifier.testTag(TeamsTags.OFFLINE)
        else -> Modifier
    }
    Box {
        IconButton(onClick = { open = true }, modifier = tag) {
            val icon = when {
                error != null -> Icons.Outlined.ErrorOutline
                offline -> Icons.Outlined.CloudOff
                else -> Icons.Outlined.MoreVert
            }
            Icon(icon, status ?: stringResource(R.string.teams_conversation_menu))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            if (status != null) {
                Text(
                    if (error != null) status else stringResource(R.string.teams_messages_offline),
                    Modifier.padding(horizontal = 12.dp, vertical = 6.dp), style = MaterialTheme.typography.bodySmall,
                )
                DropdownMenuItem(text = { Text(stringResource(R.string.teams_reconnect)) },
                    onClick = { open = false; onReconnect() })
            }
            if (onMarkRead != null) DropdownMenuItem(text = { Text(stringResource(R.string.teams_mark_read)) },
                onClick = { open = false; onMarkRead() })
        }
    }
}

/** "Offline · saved messages" with the reason and a Reconnect action; a polite live region, so a screen reader says it when it appears. */
@Composable
internal fun TeamsOfflineBanner(onReconnect: () -> Unit, modifier: Modifier = Modifier) {
    Surface(modifier.fillMaxWidth().testTag(TeamsTags.OFFLINE).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, color = MaterialTheme.colorScheme.surfaceVariant) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(Icons.Outlined.CloudOff, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.teams_offline_title), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurface)
                Text(stringResource(R.string.teams_messages_offline), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            TextButton(onClick = onReconnect) { Text(stringResource(R.string.teams_reconnect)) }
        }
    }
}

/** A command or sync error, with an optional Retry; a polite live region. */
@Composable
internal fun TeamsErrorBanner(code: String, modifier: Modifier = Modifier, onRetry: (() -> Unit)? = null) {
    Surface(modifier.fillMaxWidth().testTag(TeamsTags.ERROR).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, color = MaterialTheme.colorScheme.errorContainer) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(Icons.Outlined.ErrorOutline, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onErrorContainer)
            Text(stringResource(teamsErrorRes(code)), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onErrorContainer)
            if (onRetry != null) TextButton(onClick = onRetry) { Text(stringResource(R.string.common_retry)) }
        }
    }
}

/**
 * A centred message (docs/TEAMS-UI-POLISH.md U9): an optional icon, a title that says what is empty, an optional body that says what to do and an
 * optional action. It fills its parent; pass [fill] = false where it sits in a list, so it only takes the room it needs.
 */
@Composable
internal fun TeamsMessageState(
    title: String, modifier: Modifier = Modifier, icon: ImageVector? = null, body: String? = null, fill: Boolean = true, action: (@Composable () -> Unit)? = null,
) {
    Column(
        modifier.then(if (fill) Modifier.fillMaxSize() else Modifier.fillMaxWidth()).padding(32.dp),
        verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (icon != null) { Icon(icon, null, Modifier.size(40.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant); Spacer(Modifier.height(12.dp)) }
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        if (body != null) { Spacer(Modifier.height(6.dp)); Text(body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center) }
        if (action != null) { Spacer(Modifier.height(16.dp)); action() }
    }
}

/**
 * The accent at 6 percent over the stream: the faint row tint of the signed-in person's own messages (U3). `ThemeColorRolesTest` composites exactly
 * this over the surface and holds the text on it at 4.5:1; docs/TEAMS-UI-POLISH.md Appendix D has the numbers.
 */
internal const val OWN_MESSAGE_TINT = 0.06f

/**
 * A collapsible header's click and semantics (U11): the whole row is the button, its action reads Collapse or Expand, its value reads Expanded or
 * Collapsed, and the chevron beside it stays decorative (`contentDescription = null`). Callers add `heightIn(min = 48.dp)` for the touch target.
 */
@Composable
internal fun Modifier.disclosure(expanded: Boolean, onClick: () -> Unit): Modifier {
    val action = stringResource(if (expanded) R.string.teams_section_collapse else R.string.teams_section_expand)
    val state = stringResource(if (expanded) R.string.teams_section_expanded else R.string.teams_section_collapsed)
    return clickable(onClickLabel = action, role = Role.Button, onClick = onClick).semantics { stateDescription = state }
}
