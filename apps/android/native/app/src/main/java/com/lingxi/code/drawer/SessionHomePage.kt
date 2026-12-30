package com.lingxi.code.drawer

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.TextButton
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.components.UiTags
import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.EngineSessionState
import com.lingxi.code.model.Project
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.projectWorkspaceKey
import com.lingxi.code.project.sortProjectsForList
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.LocalMessageStyle
import java.util.TimeZone
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

fun interface SessionTitleEdit {
    suspend fun commit(title: String)
}

internal fun normalizedSessionTitle(input: String): String? = input.trim().takeIf { title ->
    title.isNotEmpty() && title.codePointCount(0, title.length) <= 200 && title.none { it.isISOControl() }
}

/** What a row of the Chat or Code list can do. */
class SessionHomeActions(
    val onNewSession: () -> Unit,
    val onOpenSession: (RecentSession) -> Unit,
    val onOpenProject: (String) -> Unit,
    val onToggleSessionPinned: (String) -> Unit,
    val onToggleProjectPinned: (String) -> Unit,
    val onContinueInMode: (RecentSession, SessionMode) -> Unit,
    val onCreateProject: () -> Unit,
    val onOpenTerminal: () -> Unit,
    /** Null where the build has no Local Apps. */
    val onOpenApps: (() -> Unit)?,
    val onArchive: ((RecentSession) -> Unit)? = null,
    val onPrepareRename: (suspend (RecentSession) -> SessionTitleEdit)? = null,
    val readStatus: (RecentSession) -> SessionReadStatus? = { null },
    val onSetOrder: ((String, List<String>) -> Unit)? = null,
    val onMoved: (RecentSession) -> Unit = {},
)

/**
 * The root of the Chat and Code sections: one mode's sessions, with what is pinned on top.
 *
 * Chat is a list by day; a session that belongs to a project names it and leads there. Code lists the projects, each
 * expanding in place to its latest sessions, then the sessions outside every project. A new conversation started here
 * takes the page's mode.
 *
 * [projects] is every project with the sessions of both modes. Code lists them all, including one that has only been
 * used in Chat: no other page leads to a project without sessions.
 */
@Composable
fun SessionHomePage(
    mode: SessionMode,
    list: SessionListState,
    sessions: EngineSessionState,
    projects: List<Project>,
    statusMessage: String?,
    runningSessionId: String?,
    awaitingSessionId: String?,
    actions: SessionHomeActions,
    modifier: Modifier = Modifier,
) {
    val t = LingXiTheme.palette
    var query by rememberSaveable { mutableStateOf("") }
    var expandedText by rememberSaveable { mutableStateOf("") }
    val expanded = remember(expandedText) { expandedText.split('\n').filter(String::isNotEmpty).toSet() }
    var showAll by rememberSaveable { mutableStateOf(listOf<String>()) }
    val searching = query.isNotBlank()

    val globalName = stringResource(R.string.drawer_workspace_global)
    val nowSeconds = System.currentTimeMillis() / 1000L
    val utcOffsetSeconds = TimeZone.getDefault().getOffset(nowSeconds * 1000L) / 1000
    // The local calendar day is part of the key so "today" rolls over at midnight.
    val localDay = Math.floorDiv(nowSeconds + utcOffsetSeconds, 86_400L)
    val groups = remember(mode, sessions.rows, projects, list.pinnedSessions, runningSessionId, awaitingSessionId, localDay, globalName, utcOffsetSeconds) {
        buildRecentGroups(
            globalName = globalName,
            globalSessions = sessions.rows,
            projects = projects,
            mode = mode,
            query = "",
            pinnedSessions = list.pinnedSessions,
            statusFor = { id ->
                when (id) {
                    awaitingSessionId -> RecentStatus.AwaitingConfirmation
                    runningSessionId -> RecentStatus.Running
                    else -> RecentStatus.Idle
                }
            },
            nowEpochSeconds = nowSeconds,
            utcOffsetSeconds = utcOffsetSeconds,
        )
    }
    val home = remember(groups, projects, list.pinnedWorkspaces) {
        buildCodeHome(groups, projects) { list.workspacePinnedAt(SessionMode.Code, it) }
    }
    val selectedProject = if (mode == SessionMode.Code && !searching) home.sessions.entries
        .firstOrNull { (_, rows) -> rows.any { it.uuid == list.activeSession } }?.key else null
    LaunchedEffect(selectedProject, list.activeSession) {
        if (selectedProject != null && selectedProject !in expanded) {
            expandedText = (expanded + selectedProject).joinToString("\n")
        }
    }

    Column(
        modifier.fillMaxSize().background(t.windowBg).windowInsetsPadding(WindowInsets.systemBars).testTag(UiTags.sessionHome(mode.wireValue)),
    ) {
        PageTopBar(title = stringResource(AppTab.of(mode).titleRes), onBack = null, trailing = { HomeActions(mode, actions) })
        SearchBar(query, stringResource(if (mode == SessionMode.Chat) R.string.drawer_search_chats_placeholder else R.string.home_search_code)) { query = it }
        // A search starts at its first result and leaves the list where it was.
        val listState = key(searching) { rememberLazyListState() }
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(start = 12.dp, end = 12.dp, bottom = 16.dp),
        ) {
            if (statusMessage != null) item(key = "status") {
                Text(statusMessage, Modifier.padding(horizontal = 10.dp, vertical = 8.dp), color = t.accent, style = MaterialTheme.typography.bodySmall)
            }
            when {
                searching -> searchResults(groups, query.trim().lowercase(), if (mode == SessionMode.Code) {
                    sortProjectsForList(projects.filter { it.name.contains(query.trim(), ignoreCase = true) }) {
                        list.workspacePinnedAt(mode, it)
                    }
                } else emptyList(), list, actions)
                mode == SessionMode.Chat -> chatHome(groups, sessions, list, actions)
                else -> codeHome(home, projects.isEmpty(), expanded, list, actions, showAll, { id ->
                    showAll = if (id in showAll) showAll - id else showAll + id
                }) { id ->
                    expandedText = (if (id in expanded) expanded - id else expanded + id).joinToString("\n")
                }
            }
        }
    }
}

@Composable
private fun HomeActions(mode: SessionMode, actions: SessionHomeActions) {
    val t = LingXiTheme.palette
    var menu by remember { mutableStateOf(false) }
    IconButton(onClick = actions.onNewSession, modifier = Modifier.testTag(UiTags.HOME_NEW_SESSION)) {
        LXIcon(LXIconName.Edit, size = 20.dp, color = t.text, contentDescription = stringResource(R.string.chat_new_chat))
    }
    Box {
        IconButton(onClick = { menu = true }, modifier = Modifier.testTag(UiTags.HOME_MORE)) {
            Icon(Icons.Default.MoreVert, stringResource(R.string.composer_more), tint = t.text)
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            @Composable
            fun entry(label: Int, tag: String, action: () -> Unit) = DropdownMenuItem(
                text = { Text(stringResource(label)) }, modifier = Modifier.testTag(tag), onClick = { menu = false; action() },
            )
            if (mode == SessionMode.Code) entry(R.string.drawer_new_or_import_project, UiTags.PROJECTS_CREATE, actions.onCreateProject)
            entry(R.string.settings_linux_section_terminal, UiTags.HOME_TERMINAL, actions.onOpenTerminal)
            actions.onOpenApps?.let { entry(R.string.apps_title, UiTags.HOME_APPS, it) }
        }
    }
}

@Composable
private fun SearchBar(query: String, placeholder: String, onQueryChange: (String) -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val t = LingXiTheme.palette
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 8.dp)
            .clip(LXRadius.field).background(if (focused) t.selection else t.fieldFill)
            .heightIn(min = 48.dp).padding(start = 14.dp),
    ) {
        LXIcon(name = LXIconName.Search, size = 16.dp, color = t.text4, stroke = 2f)
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (query.isEmpty()) Text(placeholder, color = t.text4, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            BasicTextField(
                value = query, onValueChange = onQueryChange, singleLine = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = t.text), cursorBrush = SolidColor(t.accent),
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .onFocusChanged { focused = it.isFocused }.testTag(UiTags.HOME_SEARCH),
                decorationBox = { inner -> Box(contentAlignment = Alignment.CenterStart) { inner() } },
            )
        }
        if (query.isNotEmpty()) IconButton(onClick = { onQueryChange("") }) {
            LXIcon(name = LXIconName.X, size = 13.dp, color = t.text4, stroke = 2f, contentDescription = stringResource(R.string.drawer_clear_search_a11y))
        }
    }
}

// MARK: - lists --------------------------------------------------------------

private fun bucketTitle(bucket: RecentBucket): Int = when (bucket) {
    RecentBucket.Pinned -> R.string.drawer_recents_pinned
    RecentBucket.Today -> R.string.drawer_recents_today
    RecentBucket.Yesterday -> R.string.session_relative_yesterday
    RecentBucket.LastWeek -> R.string.drawer_recents_week
    RecentBucket.Earlier -> R.string.drawer_recents_earlier
}

private fun LazyListScope.header(title: Int) = item(key = "header:$title", contentType = "header") {
    Text(
        stringResource(title), Modifier.padding(start = 10.dp, top = 14.dp, bottom = 4.dp).semantics { heading() },
        color = LingXiTheme.palette.text3, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold,
    )
}

private fun LazyListScope.message(text: @Composable () -> String) = item(key = "message") {
    Text(text(), Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 32.dp), color = LingXiTheme.palette.text3,
        style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
}

private fun LazyListScope.sessionRow(
    session: RecentSession, list: SessionListState, actions: SessionHomeActions, nested: Boolean = false,
    order: SessionOrder? = null, reveal: () -> Unit = {},
) = item(key = "session:${session.uuid}", contentType = "session") {
    SessionRowItem(session, list.activeSession == session.uuid, nested, actions, order, reveal)
}

private fun LazyListScope.orderedRows(
    rows: List<RecentSession>, visible: List<RecentSession>, list: SessionListState, actions: SessionHomeActions,
    nested: Boolean = false, reveal: () -> Unit = {},
) {
    val orders = rows.sessionOrdersFor(visible)
    visible.forEach { row ->
        sessionRow(row, list, actions, nested, orders[row.orderKey], reveal)
    }
}

private fun LazyListScope.chatHome(groups: List<RecentGroup>, state: EngineSessionState, list: SessionListState, actions: SessionHomeActions) {
    if (groups.isEmpty()) message {
        when {
            state.isLoading -> stringResource(R.string.drawer_sessions_loading)
            state.isError -> state.errorMessage ?: stringResource(R.string.drawer_sessions_load_failed)
            else -> stringResource(R.string.drawer_no_sessions)
        }
    }
    groups.firstOrNull { it.bucket == RecentBucket.Pinned }?.let { pinned ->
        header(bucketTitle(pinned.bucket))
        pinned.sessions.forEach { sessionRow(it, list, actions) }
    }
    val dated = groups.filterNot { it.bucket == RecentBucket.Pinned }
    val rows = dated.flatMap { it.sessions }.orderedInScopes(list.sessionOrders)
    val orders = rows.sessionOrdersFor(rows)
    // Dates stop being truthful section titles after a cross-day drag.
    if (rows.any { it.orderKey in list.sessionOrders }) {
        header(R.string.home_sessions)
        rows.forEach { sessionRow(it, list, actions, order = orders[it.orderKey]) }
    } else {
        dated.forEach { group ->
            header(bucketTitle(group.bucket))
            group.sessions.forEach { sessionRow(it, list, actions, order = orders[it.orderKey]) }
        }
    }
}

private fun LazyListScope.codeHome(
    home: CodeHome, noProjects: Boolean, expanded: Set<String>, list: SessionListState, actions: SessionHomeActions,
    showAll: List<String>, onShowAll: (String) -> Unit, onToggle: (String) -> Unit,
) {
    fun project(project: Project, pinned: Boolean) {
        val open = project.id in expanded
        item(key = "project:${project.id}", contentType = "project") { ProjectRowItem(project, pinned, open, actions) { onToggle(project.id) } }
        if (!open) return
        val key = "code:${projectWorkspaceKey(project.id)}"
        val sessions = home.sessions[project.id].orEmpty().inSessionOrder(list.sessionOrders[key])
        val preview = projectSessionPreview(sessions, list.activeSession) { actions.readStatus(it)?.unread == true }
        val showingAll = project.id in showAll
        orderedRows(sessions, if (showingAll) sessions else preview, list, actions, nested = true) {
            onShowAll(project.id)
        }
        if (sessions.size > preview.size) item(key = "more:${project.id}", contentType = "more") {
            Box(
                Modifier.fillMaxWidth().clip(LXRadius.field).clickable { onShowAll(project.id) }
                    .testTag("home.more.${project.id}").heightIn(min = 48.dp).padding(start = 44.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                Text(if (showingAll) stringResource(R.string.chat_tool_show_less)
                else stringResource(R.string.mobile_bots_show_more_fmt, sessions.size - preview.size),
                    color = LingXiTheme.palette.accent, style = MaterialTheme.typography.bodyMedium)
            }
        }
        item(key = "all:${project.id}", contentType = "all") {
            Box(
                Modifier.fillMaxWidth().clip(LXRadius.field).clickable { actions.onOpenProject(project.id) }
                    .testTag(UiTags.projectAll(project.id)).heightIn(min = 48.dp).padding(start = 44.dp),
                contentAlignment = Alignment.CenterStart,
            ) { Text(stringResource(R.string.home_all_sessions), color = LingXiTheme.palette.accent, style = MaterialTheme.typography.bodyMedium) }
        }
    }
    if (home.pins.isNotEmpty()) {
        header(R.string.drawer_recents_pinned)
        home.pins.forEach { pin ->
            when (pin) {
                is CodePin.ProjectPin -> project(pin.project, pinned = true)
                is CodePin.SessionPin -> sessionRow(pin.session, list, actions)
            }
        }
    }
    if (noProjects || home.projects.isNotEmpty()) header(R.string.drawer_entry_projects)
    if (noProjects) item(key = "no-projects") {
        Column(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(stringResource(R.string.drawer_no_projects_detail), color = LingXiTheme.palette.text2, style = MaterialTheme.typography.bodyMedium)
            Button(onClick = actions.onCreateProject) { Text(stringResource(R.string.drawer_new_or_import_project)) }
        }
    }
    home.projects.forEach { project(it, pinned = false) }
    if (home.loose.isNotEmpty()) {
        header(R.string.home_no_project)
        val rows = home.loose.inSessionOrder(list.sessionOrders["code:global"])
        orderedRows(rows, rows, list, actions)
    }
}

private fun LazyListScope.searchResults(groups: List<RecentGroup>, needle: String, projects: List<Project>, list: SessionListState, actions: SessionHomeActions) {
    val pins = groups.firstOrNull { it.bucket == RecentBucket.Pinned }?.sessions.orEmpty().filter { it.matches(needle) }
    val rows = groups.filterNot { it.bucket == RecentBucket.Pinned }.flatMap { it.sessions }.orderedInScopes(list.sessionOrders)
    val visible = rows.filter { it.matches(needle) }
    if (pins.isEmpty() && visible.isEmpty() && projects.isEmpty()) message { stringResource(R.string.drawer_no_match) }
    if (projects.isNotEmpty()) {
        header(R.string.drawer_entry_projects)
        items(projects, key = { "project:${it.id}" }, contentType = { "project" }) {
            ProjectRowItem(it, list.workspacePinnedAt(SessionMode.Code, projectWorkspaceKey(it.id)) != null, open = false, actions, onToggle = null)
        }
    }
    if (pins.isNotEmpty() || visible.isNotEmpty()) {
        header(R.string.home_sessions)
        pins.forEach { sessionRow(it, list, actions) }
        orderedRows(rows, visible, list, actions)
    }
}

// MARK: - rows ---------------------------------------------------------------

/** The name opens the project; the chevron expands it in place. */
@Composable
private fun ProjectRowItem(project: Project, pinned: Boolean, open: Boolean, actions: SessionHomeActions, onToggle: (() -> Unit)?) {
    val t = LingXiTheme.palette
    var menu by remember { mutableStateOf(false) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) {
            Row(
                Modifier.fillMaxWidth().clip(LXRadius.field)
                    .combinedClickable(onClick = { actions.onOpenProject(project.id) }, onLongClick = { menu = true })
                    .testTag(UiTags.projectRow(project.id)).heightIn(min = 52.dp).padding(horizontal = 10.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                LXIcon(LXIconName.Folder, size = 20.dp, color = t.text3)
                Text(project.name, Modifier.weight(1f, fill = false), color = t.text, style = MaterialTheme.typography.bodyLarge,
                    fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (pinned) PinMark()
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(
                    text = { Text(stringResource(if (pinned) R.string.drawer_session_unpin else R.string.drawer_session_pin)) },
                    onClick = { menu = false; actions.onToggleProjectPinned(project.id) },
                )
            }
        }
        if (onToggle != null) {
            val state = stringResource(if (open) R.string.teams_section_expanded else R.string.teams_section_collapsed)
            IconButton(onClick = onToggle, modifier = Modifier.testTag(UiTags.projectExpand(project.id)).semantics { stateDescription = state }) {
                LXIcon(if (open) LXIconName.Chevron else LXIconName.ChevronR, size = 16.dp, color = t.text3, contentDescription = project.name)
            }
        }
    }
}

@Composable
private fun PinMark() = LXIcon(LXIconName.Pin, size = 12.dp, color = LingXiTheme.palette.text4, stroke = 1.8f, contentDescription = stringResource(R.string.drawer_recents_pinned))

@Composable
private fun SessionRowItem(
    session: RecentSession, active: Boolean, nested: Boolean, actions: SessionHomeActions,
    order: SessionOrder?, reveal: () -> Unit,
) {
    val t = LingXiTheme.palette
    var menu by remember(session.scope, session.mode, session.transcriptPath) { mutableStateOf(false) }
    var reorder by remember(session.uuid, session.orderKey) { mutableStateOf(false) }
    val sortable = order?.takeIf { actions.onSetOrder != null && it.visible.size > 1 }
    fun save(ids: List<String>, moved: List<RecentSession>) {
        actions.onSetOrder?.invoke(session.orderKey, ids)
        moved.forEach(actions.onMoved)
        if (nested && order != null && order.rows.size > order.visible.size) reveal()
    }
    var renameTarget by remember(session.uuid, session.scope, session.mode, session.transcriptPath) {
        mutableStateOf<RecentSession?>(null)
    }
    var archiveTarget by remember(session.scope, session.mode, session.transcriptPath) { mutableStateOf<RecentSession?>(null) }
    val read = actions.readStatus(session)
    val unreadLabel = stringResource(R.string.inbox_unread)
    val project = (session.scope as? ConversationScope.Project)?.projectId.takeIf { !nested }
    val pinned = session.pinnedAtEpochMillis != null
    Box(Modifier.padding(start = if (nested) 32.dp else 0.dp)) {
        Column(Modifier.fillMaxWidth().clip(LXRadius.field).background(if (active) t.selection else Color.Transparent)) {
            Row(
                Modifier.fillMaxWidth().semantics {
                    selected = active
                    if (read?.unread == true) stateDescription = unreadLabel
                }
                    .combinedClickable(onClick = { actions.onOpenSession(session) }, onLongClick = { menu = true })
                    .testTag(UiTags.homeSession(session.uuid)).heightIn(min = 48.dp).padding(horizontal = 10.dp),
                // The project's name sits right under the title.
                verticalAlignment = if (project == null) Alignment.CenterVertically else Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (read?.unread == true) Box(Modifier.size(7.dp).background(t.accent, androidx.compose.foundation.shape.CircleShape))
                    Text(session.title, Modifier.weight(1f, fill = false), color = t.text,
                        style = LocalMessageStyle.current,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (pinned) PinMark()
                }
                when (session.status) {
                    RecentStatus.Idle -> Text(session.relativeTime, color = t.text3, style = MaterialTheme.typography.labelMedium, maxLines = 1)
                    RecentStatus.Running -> Text(stringResource(R.string.chat_status_running), color = t.accent, style = MaterialTheme.typography.labelMedium, maxLines = 1)
                    RecentStatus.AwaitingConfirmation -> Text(stringResource(R.string.drawer_status_awaiting), color = t.statusTesting,
                        style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, maxLines = 1)
                }
            }
            if (project != null) Box(
                Modifier.clip(LXRadius.field).clickable { actions.onOpenProject(project) }.testTag(UiTags.homeSessionProject(session.uuid))
                    .heightIn(min = 48.dp).padding(horizontal = 10.dp),
                contentAlignment = Alignment.TopStart,
            ) { Text(session.workspaceName, color = t.accent, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            val other = if (session.mode == SessionMode.Chat) SessionMode.Code else SessionMode.Chat
            DropdownMenuItem(
                text = { Text(stringResource(if (pinned) R.string.drawer_session_unpin else R.string.drawer_session_pin)) },
                onClick = { menu = false; actions.onToggleSessionPinned(session.uuid) },
            )
            if (read != null) DropdownMenuItem(
                text = { Text(stringResource(if (read.unread) R.string.inbox_mark_read else R.string.inbox_mark_unread)) },
                onClick = { menu = false; read.toggle() },
            )
            if (sortable != null) {
                val index = sortable.visible.indexOf(session)
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.home_session_reorder)) },
                    onClick = { menu = false; reorder = true },
                )
                listOf(index - 1, index + 1).filter { it in sortable.visible.indices }.forEach { to ->
                    DropdownMenuItem(
                        text = { Text(stringResource(if (to < index) R.string.home_session_move_up else R.string.home_session_move_down)) },
                        onClick = {
                            menu = false
                            reorderedSessionIds(sortable.rows, sortable.visible, index, to)?.let { save(it, listOf(session)) }
                        },
                    )
                }
            }
            DropdownMenuItem(
                text = { Text(stringResource(R.string.drawer_session_continue_in, stringResource(AppTab.of(other).titleRes))) },
                modifier = Modifier.testTag(UiTags.homeSessionFork(session.uuid, other.wireValue)),
                onClick = { menu = false; actions.onContinueInMode(session, other) },
            )
            if (actions.onPrepareRename != null && !session.transcriptPath.isNullOrBlank()) DropdownMenuItem(
                text = { Text(stringResource(R.string.home_session_rename)) },
                modifier = Modifier.testTag("home.rename.${session.uuid}"),
                onClick = { menu = false; renameTarget = session },
            )
            if (actions.onArchive != null && !session.transcriptPath.isNullOrBlank()) DropdownMenuItem(
                text = { Text(stringResource(R.string.settings_parity_archive)) },
                onClick = { menu = false; archiveTarget = session },
            )
        }
    }
    if (reorder && sortable != null) {
        SessionOrderDialog(sortable, session, { reorder = false }) { ids, moved ->
            reorder = false
            save(ids, moved)
        }
    }
    renameTarget?.let { target ->
        actions.onPrepareRename?.let { prepare ->
            SessionTitleDialog(target, prepare) { renameTarget = null }
        }
    }
    archiveTarget?.let { target ->
        com.lingxi.code.theme.ConfirmDialog(
            title = target.title, body = stringResource(R.string.home_archive_confirmation),
            confirm = stringResource(R.string.settings_parity_archive), confirmTag = "home.archive.confirm",
            onDismiss = { archiveTarget = null },
            onConfirm = { archiveTarget = null; actions.onArchive?.invoke(target) },
        )
    }
}

@Composable
private fun SessionTitleDialog(
    target: RecentSession, prepare: suspend (RecentSession) -> SessionTitleEdit, close: () -> Unit,
) {
    val t = LingXiTheme.palette
    val scope = rememberCoroutineScope()
    var draft by remember(target) { mutableStateOf(target.title) }
    var edit by remember(target) { mutableStateOf<SessionTitleEdit?>(null) }
    var failed by remember(target) { mutableStateOf(false) }
    var saving by remember(target) { mutableStateOf(false) }
    val title = normalizedSessionTitle(draft)
    LaunchedEffect(target) {
        try {
            edit = prepare(target)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            failed = true
        }
    }
    AlertDialog(
        onDismissRequest = { if (!saving) close() },
        title = { Text(stringResource(R.string.home_session_rename)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                BasicTextField(
                    value = draft, onValueChange = { draft = it }, singleLine = true, enabled = !saving,
                    modifier = Modifier.fillMaxWidth().background(t.fieldFill, LXRadius.field).padding(12.dp)
                        .testTag("home.rename.input"),
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = t.text), cursorBrush = SolidColor(t.accent),
                )
                if (failed || title == null) Text(
                    stringResource(if (failed) R.string.home_session_rename_failed else R.string.home_session_title_invalid),
                    color = t.statusError, style = MaterialTheme.typography.bodySmall,
                )
            }
        },
        confirmButton = {
            TextButton(
                enabled = !saving && edit != null && title != null && title != target.title,
                onClick = {
                    val operation = edit ?: return@TextButton
                    if (saving || title == null) return@TextButton
                    saving = true
                    scope.launch {
                        try {
                            operation.commit(title)
                            close()
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            failed = true
                        } finally {
                            saving = false
                        }
                    }
                },
            ) { Text(stringResource(R.string.common_save)) }
        },
        dismissButton = {
            TextButton(enabled = !saving, onClick = close) { Text(stringResource(R.string.common_cancel)) }
        },
    )
}
