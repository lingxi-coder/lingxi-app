package com.lingxi.code.drawer

import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme
import java.util.TimeZone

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
)

/** Sessions shown under an expanded project; the rest are on its page. */
private const val EXPANDED_ROWS = 3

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
    val searching = query.isNotBlank()

    val globalName = stringResource(R.string.drawer_workspace_global)
    val nowSeconds = System.currentTimeMillis() / 1000L
    val utcOffsetSeconds = TimeZone.getDefault().getOffset(nowSeconds * 1000L) / 1000
    // The local calendar day is part of the key so "today" rolls over at midnight.
    val localDay = Math.floorDiv(nowSeconds + utcOffsetSeconds, 86_400L)
    val groups = remember(mode, sessions.rows, projects, query, list.pinnedSessions, runningSessionId, awaitingSessionId, localDay) {
        buildRecentGroups(
            globalName = globalName,
            globalSessions = sessions.rows,
            projects = projects,
            mode = mode,
            query = query,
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
                searching -> searchResults(groups, if (mode == SessionMode.Code) projects.filter { it.name.contains(query.trim(), ignoreCase = true) } else emptyList(), list, actions)
                mode == SessionMode.Chat -> chatHome(groups, sessions, list, actions)
                else -> codeHome(home, projects.isEmpty(), expanded, list, actions) { id ->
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
    val t = LingXiTheme.palette
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 8.dp)
            .clip(LXRadius.field).background(t.surface).border(0.5.dp, t.border, LXRadius.field)
            .heightIn(min = 48.dp).padding(start = 14.dp),
    ) {
        LXIcon(name = LXIconName.Search, size = 16.dp, color = t.text4, stroke = 2f)
        Box(Modifier.weight(1f)) {
            if (query.isEmpty()) Text(placeholder, color = t.text4, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            BasicTextField(
                value = query, onValueChange = onQueryChange, singleLine = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = t.text), cursorBrush = SolidColor(t.accent),
                modifier = Modifier.fillMaxWidth().testTag(UiTags.HOME_SEARCH),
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

private fun LazyListScope.sessionRow(session: RecentSession, list: SessionListState, actions: SessionHomeActions, nested: Boolean = false) =
    item(key = "session:${session.uuid}", contentType = "session") { SessionRowItem(session, list.activeSession == session.uuid, nested, actions) }

private fun LazyListScope.chatHome(groups: List<RecentGroup>, state: EngineSessionState, list: SessionListState, actions: SessionHomeActions) {
    if (groups.isEmpty()) message {
        when {
            state.isLoading -> stringResource(R.string.drawer_sessions_loading)
            state.isError -> state.errorMessage ?: stringResource(R.string.drawer_sessions_load_failed)
            else -> stringResource(R.string.drawer_no_sessions)
        }
    }
    groups.forEach { group ->
        header(bucketTitle(group.bucket))
        group.sessions.forEach { sessionRow(it, list, actions) }
    }
}

private fun LazyListScope.codeHome(
    home: CodeHome, noProjects: Boolean, expanded: Set<String>, list: SessionListState, actions: SessionHomeActions, onToggle: (String) -> Unit,
) {
    fun project(project: Project, pinned: Boolean) {
        val open = project.id in expanded
        item(key = "project:${project.id}", contentType = "project") { ProjectRowItem(project, pinned, open, actions) { onToggle(project.id) } }
        if (!open) return
        home.sessions[project.id].orEmpty().take(EXPANDED_ROWS).forEach { sessionRow(it, list, actions, nested = true) }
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
        home.loose.forEach { sessionRow(it, list, actions) }
    }
}

private fun LazyListScope.searchResults(groups: List<RecentGroup>, projects: List<Project>, list: SessionListState, actions: SessionHomeActions) {
    if (groups.isEmpty() && projects.isEmpty()) message { stringResource(R.string.drawer_no_match) }
    if (projects.isNotEmpty()) {
        header(R.string.drawer_entry_projects)
        items(projects, key = { "project:${it.id}" }, contentType = { "project" }) {
            ProjectRowItem(it, list.workspacePinnedAt(SessionMode.Code, projectWorkspaceKey(it.id)) != null, open = false, actions, onToggle = null)
        }
    }
    if (groups.isNotEmpty()) {
        header(R.string.home_sessions)
        groups.forEach { group -> group.sessions.forEach { sessionRow(it, list, actions) } }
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
private fun SessionRowItem(session: RecentSession, active: Boolean, nested: Boolean, actions: SessionHomeActions) {
    val t = LingXiTheme.palette
    var menu by remember { mutableStateOf(false) }
    val project = (session.scope as? ConversationScope.Project)?.projectId.takeIf { !nested }
    val pinned = session.pinnedAtEpochMillis != null
    Box(Modifier.padding(start = if (nested) 32.dp else 0.dp)) {
        Column(Modifier.fillMaxWidth().clip(LXRadius.field).background(if (active) t.selection else Color.Transparent)) {
            Row(
                Modifier.fillMaxWidth().semantics { selected = active }
                    .combinedClickable(onClick = { actions.onOpenSession(session) }, onLongClick = { menu = true })
                    .testTag(UiTags.homeSession(session.uuid)).heightIn(min = if (project == null) 48.dp else 40.dp).padding(horizontal = 10.dp),
                // The project's name sits right under the title.
                verticalAlignment = if (project == null) Alignment.CenterVertically else Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(session.title, Modifier.weight(1f, fill = false), color = t.text,
                        style = if (nested) MaterialTheme.typography.bodyMedium else MaterialTheme.typography.bodyLarge,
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
                    .heightIn(min = 32.dp).padding(horizontal = 10.dp).padding(top = 2.dp),
                contentAlignment = Alignment.TopStart,
            ) { Text(session.workspaceName, color = t.accent, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            val other = if (session.mode == SessionMode.Chat) SessionMode.Code else SessionMode.Chat
            DropdownMenuItem(
                text = { Text(stringResource(if (pinned) R.string.drawer_session_unpin else R.string.drawer_session_pin)) },
                onClick = { menu = false; actions.onToggleSessionPinned(session.uuid) },
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.drawer_session_continue_in, stringResource(AppTab.of(other).titleRes))) },
                modifier = Modifier.testTag(UiTags.homeSessionFork(session.uuid, other.wireValue)),
                onClick = { menu = false; actions.onContinueInMode(session, other) },
            )
        }
    }
}
