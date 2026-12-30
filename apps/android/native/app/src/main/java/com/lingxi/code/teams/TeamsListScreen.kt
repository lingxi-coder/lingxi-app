package com.lingxi.code.teams

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.inbox.ConversationUnread
import com.lingxi.code.tabs.TabLogic
import com.lingxi.code.theme.BotAvatar
import com.lingxi.code.theme.PersonAvatar
import com.lingxi.code.theme.ConversationLead
import com.lingxi.code.theme.TeamTile
import com.lingxi.code.theme.lingxiOutlinedColors

/** The Teams root (phone) or the left pane (wide): team switcher, search, new conversation, banners and the three groups. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun TeamsListScreen(
    uid: String,
    teams: TeamsState,
    messaging: TeamMessagingState,
    collapsed: Set<String>,
    unreadByTeam: Map<String, ConversationUnread>,
    openConversationId: String,
    listState: LazyListState,
    onOpenConversation: (String) -> Unit,
    onSwitchTeam: () -> Unit,
    onNew: (String) -> Unit,
    onToggleSection: (String) -> Unit,
    onMarkRead: (TeamMessageConversation) -> Unit,
    onReconnect: () -> Unit,
    onDiscardCreation: () -> Unit,
    onMessageBot: (String) -> Unit = {},
    onBotExample: (String, String) -> Unit = { _, _ -> },
    onArtifact: (String) -> Unit = {},
    onRefreshTask: (String) -> Unit = {},
    onCancelTask: (String) -> Unit = {},
    onReviewTask: (String) -> Unit = {},
    onDiscardCommand: (String) -> Unit = {},
    modifier: Modifier = Modifier,
    projectedUnread: Map<String, ConversationUnread> = emptyMap(),
    onLoadConversations: (all: Boolean) -> Unit = {},
    reportModel: TeamMessagingModel? = null,
) {
    val team = teams.teams.firstOrNull { it.id == teams.selectedId }
    var showingReport by remember(team?.id, team?.generation, uid) { mutableStateOf(false) }
    if (showingReport && team != null && reportModel != null && !messaging.revoked) {
        key(team.id, team.generation, uid, reportModel) {
            TeamTaskReportExport(reportModel, team, uid, !messaging.offline) { showingReport = false }
        }
    }
    val members = teams.detail?.members.orEmpty()
    val strings = rememberTeamsListStrings()
    val conversations = messaging.cache?.conversations.orEmpty()
    val bots = messaging.bots
    val memberBots = TeamBotEntry.memberDirectory(bots)
    val now = rememberNowMs()
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var newMenu by remember { mutableStateOf(false) }
    LaunchedEffect(query.isNotBlank(), messaging.directoryHasMore, team?.id) {
        if (query.isNotBlank() && messaging.directoryHasMore) onLoadConversations(true)
    }
    val roster = remember(members, bots) { TeamsListLogic.Roster(members, bots) }
    val labels = remember(conversations, roster, uid, strings) { TeamsListLogic.conversationLabels(conversations, roster, uid, strings) }
    val visible = remember(conversations, labels, query) { conversations.filter { TeamsListLogic.conversationMatches(labels[it.id].orEmpty(), query) } }
    val groups = remember(visible, uid) { TeamsListLogic.groupConversations(visible, uid) }
    val unreadOf = { c: TeamMessageConversation -> projectedUnread[c.id] ?: ConversationUnread(0) }
    val online = !messaging.offline
    val otherTeamsUnread = unreadByTeam.any { (id, unread) -> id != teams.selectedId && unread.active }
    val invalid = messaging.error == "INVALID_DATA" || messaging.error == "INVALID_MESSAGE_SNAPSHOT"
    val listError = messaging.error.isNotEmpty() && !invalid && !messaging.revoked && messaging.error != "SERVICE_UNAVAILABLE"
    val otherUnread = stringResource(R.string.teams_other_unread)
    val switchTeam = stringResource(R.string.teams_switch_team)

    Column(modifier.fillMaxSize().testTag(TeamsTags.LIST)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            if (searching) {
                val focus = remember { FocusRequester() }
                LaunchedEffect(Unit) { focus.requestFocus() }
                OutlinedTextField(
                    value = query, onValueChange = { query = it }, singleLine = true,
                    placeholder = { Text(stringResource(R.string.teams_search_placeholder)) },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), keyboardActions = KeyboardActions(onSearch = { }),
                    modifier = Modifier.weight(1f).focusRequester(focus).testTag(TeamsTags.SEARCH_FIELD),
                    colors = lingxiOutlinedColors(),
                )
                IconButton(onClick = { searching = false; query = "" }) { Icon(Icons.Outlined.Close, stringResource(R.string.common_close)) }
            } else {
                Row(
                    Modifier.weight(1f, fill = false).heightIn(min = 48.dp).clip(MaterialTheme.shapes.medium).clickable(onClickLabel = switchTeam, onClick = onSwitchTeam).padding(horizontal = 8.dp, vertical = 6.dp).testTag(TeamsTags.TEAM_CHIP),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (team != null) TeamTile(team.id, team.name, 20.dp)
                    Text(team?.name ?: stringResource(R.string.teams_choose_team), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(20.dp))
                    // The dot speaks as text, so inside the chip's one merged element it reads after the team name instead of replacing it.
                    if (otherTeamsUnread) Box(Modifier.size(8.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primary).semantics { text = AnnotatedString(otherUnread) })
                }
                Spacer(Modifier.weight(1f))
                IconButton(onClick = { searching = true }, modifier = Modifier.testTag(TeamsTags.SEARCH)) { Icon(Icons.Outlined.Search, stringResource(R.string.teams_search_placeholder)) }
                Box {
                    IconButton(onClick = { newMenu = true }, modifier = Modifier.testTag(TeamsTags.NEW)) { Icon(Icons.Outlined.Edit, stringResource(R.string.teams_conversation_new)) }
                    DropdownMenu(expanded = newMenu, onDismissRequest = { newMenu = false }) {
                        DropdownMenuItem(text = { Text(stringResource(R.string.teams_new_message_title)) }, onClick = { newMenu = false; onNew("newMessage") })
                        DropdownMenuItem(text = { Text(stringResource(R.string.teams_new_channel_title)) }, onClick = { newMenu = false; onNew("newChannel") })
                        DropdownMenuItem(text = { Text(stringResource(R.string.teams_new_bot_title)) }, onClick = { newMenu = false; onNew("newBot") })
                    }
                }
            }
            if (!invalid && !messaging.revoked) TeamsConnectionMenu(
                error = messaging.error.takeIf { listError },
                offline = messaging.directoryReady && messaging.offline,
                onReconnect = onReconnect,
            )
        }

        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                invalid -> TeamsMessageState(stringResource(R.string.teams_error_invalid_data), Modifier.testTag(TeamsTags.INVALID_DATA), action = { TextButton(onClick = onReconnect) { Text(stringResource(R.string.common_retry)) } })
                messaging.revoked -> TeamsMessageState(stringResource(R.string.teams_stale_error), action = { TextButton(onClick = onReconnect) { Text(stringResource(R.string.common_retry)) } })
                !messaging.directoryReady -> {
                    if (messaging.error.isNotEmpty()) TeamsMessageState(stringResource(teamsErrorRes(messaging.error)), action = { TextButton(onClick = onReconnect) { Text(stringResource(R.string.common_retry)) } })
                    else Column(
                        Modifier.fillMaxSize().testTag(TeamsTags.LOADING),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
                    ) {
                        CircularProgressIndicator(Modifier.size(28.dp))
                        Text(stringResource(R.string.teams_loading), style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                !messaging.directoryHasMore && conversations.isEmpty() && messaging.cache?.creation == null && bots.isEmpty() && messaging.tasks.isEmpty() -> TeamsMessageState(
                    stringResource(R.string.teams_no_conversations), Modifier.testTag(TeamsTags.NO_CONVERSATIONS), body = stringResource(R.string.teams_no_conversations_hint),
                    action = { TextButton(onClick = { onNew("newMessage") }) { Text(stringResource(R.string.teams_conversation_new)) } },
                )
                !messaging.directoryHasMore && visible.isEmpty() && query.isNotBlank() -> TeamsMessageState(stringResource(R.string.teams_no_matches), Modifier.testTag(TeamsTags.NO_MATCHES))
                else -> LazyColumn(Modifier.fillMaxSize(), state = listState) {
                    // The team's shared Bots, as rows like the conversations: the Bot's own art, its name and its state (U1: "Bots", never "Assistants"). A paused
                    // Bot stays listed, so its state can be read, but cannot be asked; the lines under the row are the member-safe projection of the Bot.
                    if (query.isBlank() && memberBots.isNotEmpty()) {
                        item(key = "assistants") { Text(stringResource(R.string.remote_bots), Modifier.padding(16.dp).semantics { heading() }, style = MaterialTheme.typography.titleSmall) }
                        items(memberBots, key = { "assistant-${it.sharedBotId}" }) { bot ->
                            Column(Modifier.fillMaxWidth()) {
                                TeamBotRow(bot, enabled = bot.selectable, onClick = { onMessageBot(bot.sharedBotId) })
                                // In the column of the row's text: the avatar (40 dp) and its gap (12 dp) after the 16 dp edge.
                                Column(Modifier.fillMaxWidth().padding(start = 68.dp, end = 16.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    if (bot.description.isNotBlank()) Text(bot.description, style = MaterialTheme.typography.bodyMedium)
                                    TeamBotMemberInfo(bot, bots = bots, enabled = !messaging.submitting && messaging.cache?.creation == null, onExample = { onBotExample(bot.sharedBotId, it) })
                                }
                            }
                        }
                    }
                    if (query.isBlank() && (messaging.tasks.isNotEmpty() || reportModel != null)) {
                        item(key = "tasks") {
                            Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                                Text(stringResource(R.string.teams_recent_tasks), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
                                if (reportModel != null && team != null) TextButton(
                                    onClick = { showingReport = true }, enabled = online && !messaging.revoked,
                                ) { Text(stringResource(R.string.teams_report_export)) }
                            }
                        }
                        items(messaging.tasks, key = { "task-${it.taskId}" }) { task ->
                            val bot = roster.botsById[task.sharedBotId]
                            TeamTaskCard(
                                task, bot?.name ?: strings.bot, onArtifact, onRefreshTask, viewer = messaging.cache?.let { TeamMemberRef(uid, it.generation) }, maintainer = bot?.maintainer,
                                bots = bots, tasks = messaging.tasks,
                                recipientName = task.wait?.let { wait -> roster.memberNames[wait.recipient.uid]?.takeIf { it.isNotEmpty() } } ?: strings.member, onCancel = onCancelTask, onReview = onReviewTask,
                                // A card in the list has no message column around it: it takes the list's own 16 dp edge.
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                            )
                            if (task.conversationId in labels && task.conversationId != openConversationId) {
                                TextButton(onClick = { onOpenConversation(task.conversationId) }, modifier = Modifier.padding(horizontal = 12.dp)) {
                                    Text(stringResource(R.string.inbox_open_conversation))
                                }
                            }
                        }
                    }
                    items(messaging.cache?.commands.orEmpty().filter { it.has("error") }, key = { "command-${it.getString("commandId")}" }) { command ->
                        Column(Modifier.padding(16.dp)) {
                            Text(stringResource(teamsErrorRes(command.getString("error"))), style = MaterialTheme.typography.bodySmall)
                            TextButton(onClick = { onDiscardCommand(command.getString("commandId")) }) { Text(stringResource(R.string.teams_message_discard)) }
                        }
                    }
                    messaging.cache?.creation?.let { creation ->
                        item(key = "creation") { PendingCreationRow(creation, now, onDiscardCreation) }
                    }
                    val sections = listOf(
                        Triple(TeamsWorkspace.SECTION_CHANNELS, R.string.teams_group_channels, groups.channels),
                        Triple(TeamsWorkspace.SECTION_DIRECT, R.string.teams_group_direct, groups.direct),
                        Triple(TeamsWorkspace.SECTION_BOTS, R.string.teams_group_bot_chats, groups.botDirect),
                    )
                    for ((id, title, rows) in sections) {
                        if (rows.isEmpty()) continue
                        val isCollapsed = id in collapsed
                        item(key = "section-$id") { SectionHeader(id, stringResource(title), isCollapsed,
                            ConversationUnread(rows.sumOf { unreadOf(it).count }, rows.any { unreadOf(it).manual }), onClick = { onToggleSection(id) }) }
                        if (!isCollapsed) items(rows, key = { "row-${it.id}" }) { conversation ->
                            val unread = unreadOf(conversation)
                            val last = conversation.lastMessage
                            val preview = TeamsListLogic.conversationPreviewParts(conversation, uid, strings) { message ->
                                if (message.authorKind == "task") message.authorTaskName.orEmpty()
                                else if (message.authorKind == "shared_bot") roster.botsById[message.authorSharedBotId]?.name ?: strings.bot
                                else roster.memberNames[message.authorUid]?.takeIf { it.isNotEmpty() } ?: strings.member
                            }
                            ConversationRow(
                                conversation, labels[conversation.id].orEmpty(), preview, listTimeText(last?.atMs, now), unread, selected = conversation.id == openConversationId,
                                canMarkRead = unread.active && online, members = members, bots = bots, uid = uid, strings = strings,
                                onClick = { onOpenConversation(conversation.id) }, onMarkRead = { onMarkRead(conversation) },
                            )
                        }
                    }
                    if (messaging.directoryHasMore) item(key = "conversation-page") {
                        TextButton(onClick = { onLoadConversations(false) }, enabled = !messaging.directoryLoading,
                            modifier = Modifier.fillMaxWidth()) {
                            Text(stringResource(if (messaging.directoryLoading) R.string.teams_loading else R.string.teams_live_load_more))
                        }
                    }
                }
            }
        }
    }
}

/** A collapsible group heading (U11): the whole row is the 48 dp button, the chevron is decorative, the state is spoken as Expanded or Collapsed. */
@Composable
private fun SectionHeader(id: String, title: String, collapsed: Boolean, unread: ConversationUnread, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).disclosure(expanded = !collapsed, onClick = onClick).padding(horizontal = 16.dp, vertical = 8.dp).testTag(TeamsTags.section(id)),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(title, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
        if (collapsed && unread.active) UnreadBadge(unread.count, manual = unread.manual)
        Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(20.dp).rotate(if (collapsed) -90f else 0f), tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** One shared Bot of the team: its avatar (keyed by `avatarId`), its name and its state; a tap opens or starts its Bot chat, unless the Bot cannot be asked ([enabled]). */
@Composable
private fun TeamBotRow(bot: TeamBotCard, enabled: Boolean, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = enabled, onClickLabel = stringResource(R.string.teams_bot_message), onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 10.dp).testTag("teams.assistant.${bot.sharedBotId}"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        BotAvatar(bot.avatarId, 40.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(bot.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(botAvailabilityText(bot), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ConversationRow(
    conversation: TeamMessageConversation, label: String, preview: ConversationPreview, time: String, unread: ConversationUnread, selected: Boolean, canMarkRead: Boolean,
    members: List<TeamMember>, bots: List<TeamBotCard>, uid: String, strings: TeamsListStrings, onClick: () -> Unit, onMarkRead: () -> Unit,
) {
    var menu by remember { mutableStateOf(false) }
    val markRead = stringResource(R.string.teams_mark_read)
    Box {
        ConversationListRow(label, preview, time, unread, modifier = Modifier
            .background(if (selected) MaterialTheme.colorScheme.surfaceVariant else Color.Transparent)
            .combinedClickable(onClick = onClick, onLongClick = if (canMarkRead) ({ menu = true }) else null)
            .semantics { if (canMarkRead) customActions = listOf(CustomAccessibilityAction(markRead) { onMarkRead(); true }) }
            .testTag(TeamsTags.row(conversation.id))) { size ->
            if (conversation.kind == "channel" || conversation.kind == "group") PersonAvatar(conversation.id, label, size)
            else ConversationLead(conversation, members, bots, uid, strings, size, label)
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text(markRead) }, onClick = { menu = false; onMarkRead() })
        }
    }
}

/** The unread pill; the number stops at `99+`. */
@Composable
internal fun UnreadBadge(
    count: Int, modifier: Modifier = Modifier, manual: Boolean = false,
    containerColor: Color = MaterialTheme.colorScheme.primary, contentColor: Color = MaterialTheme.colorScheme.onPrimary,
) {
    if (count == 0 && manual) {
        val label = stringResource(R.string.inbox_unread)
        Box(modifier.size(8.dp).background(containerColor, CircleShape).semantics { contentDescription = label })
        return
    }
    val text = TabLogic.tabBadgeText(count) ?: return
    val label = stringResource(R.string.tabs_badge_unread_fmt, count)
    Box(
        modifier.defaultMinSize(minWidth = 20.dp, minHeight = 20.dp).clip(CircleShape).background(containerColor).padding(horizontal = 6.dp)
            .clearAndSetSemantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { Text(text, style = MaterialTheme.typography.labelSmall, color = contentColor, fontWeight = FontWeight.SemiBold, maxLines = 1) }
}

/** A conversation being created: kept in the command journal and retried until the server answers. */
@Composable
private fun PendingCreationRow(creation: org.json.JSONObject, now: Long, onDiscard: () -> Unit) {
    val failed = creation.has("error")
    val attempted = creation.optBoolean("attempted")
    val status = when {
        failed -> stringResource(teamsErrorRes(creation.getString("error")))
        attempted -> stringResource(R.string.teams_message_confirming)
        else -> stringResource(R.string.teams_message_pending)
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text((creation.optJSONObject("payload") ?: creation).optString("title"), style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(status, style = MaterialTheme.typography.bodySmall, color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
        TextButton(onClick = onDiscard, enabled = !(attempted && !failed) && creation.optLong("leaseUntil") <= now) { Text(stringResource(R.string.teams_message_discard)) }
        HorizontalDivider()
    }
}
