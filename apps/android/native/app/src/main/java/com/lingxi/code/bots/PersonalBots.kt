package com.lingxi.code.bots

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.components.materialIcon
import com.lingxi.code.conversation.permissionModeLabel
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.settings.ProviderAccountModelAvailability
import com.lingxi.code.settings.SettingsRow
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.LocalWideLayout
import com.lingxi.code.tabs.OnTabReselected
import com.lingxi.code.tabs.TabShellState
import com.lingxi.code.teams.TeamsMessageState
import com.lingxi.code.teams.listTimeText
import com.lingxi.code.teams.rememberNowMs
import com.lingxi.code.theme.BotAvatar
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LocalPalette
import kotlinx.coroutines.launch

@Composable
internal fun BotLocationSwitch(remote: Boolean, onChange: () -> Unit) {
    val palette = LocalPalette.current
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)
        .clip(LXRadius.field).background(palette.fieldFill).selectableGroup()) {
        for (isRemote in listOf(false, true)) {
            val selected = remote == isRemote
            Text(
                text = stringResource(if (isRemote) R.string.drawer_remote_controllers else R.string.project_storage_local),
                style = MaterialTheme.typography.labelLarge,
                color = if (selected) palette.accent else palette.text2,
                textAlign = TextAlign.Center,
                modifier = Modifier.weight(1f).clip(LXRadius.field)
                    .background(if (selected) palette.selection else Color.Transparent)
                    .selectable(selected = selected, role = Role.Tab) { if (!selected) onChange() }
                    .testTag(if (isRemote) "bots.remote" else "bots.device")
                    .heightIn(min = 48.dp).wrapContentHeight().padding(horizontal = 6.dp, vertical = 6.dp),
            )
        }
    }
}

@Composable
internal fun PersonalBots(
    shell: TabShellState,
    store: ProjectStore,
    models: List<ProviderAccountModelAvailability>,
    modifier: Modifier,
    screen: PersonalBotsModel = viewModel(),
) {
    val state by store.state.collectAsStateWithLifecycle()
    val rows = remember(state.projects, shell.botDraftCatalog, shell.runningBotSession, shell.awaitingBotSession) {
        personalBotRows(state.projects, shell.botDraftCatalog, shell.runningBotSession, shell.awaitingBotSession)
    }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val wide = LocalWideLayout.current
    val selected = rows.firstOrNull { it.record.id == screen.selectedId }
    val draft = screen.draft
    SideEffect(screen::discardUnauthorizedReviews)
    val depth = (if (selected != null) 1 else 0) + (if (draft != null) 1 else 0)
    LaunchedEffect(depth) { shell.reportDepth(AppTab.Bots, depth) }
    fun back() {
        shell.leavePersonalBot()
        if (draft != null) screen.cancelEdit() else screen.selectedId = null
    }
    BackHandler(enabled = depth > 0, onBack = ::back)
    OnTabReselected(AppTab.Bots) { if (depth > 0) back() else scope.launch { list.scrollToItem(0) } }

    Box(modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)
        .windowInsetsPadding(WindowInsets.systemBars).imePadding().testTag(BotsTags.ROOT), contentAlignment = Alignment.TopCenter) {
        if (draft != null) {
            val replacement = if (draft.expected == null || state.loading || state.storageUnavailable) null
                else draft.replacement(rows.firstOrNull { it.record.id == draft.expected.id }?.record)
            key(draft.install, draft.expected?.id, draft.expected?.personalBot?.revision) {
                PersonalBotEditor(draft, remember(models) { personalBotModels(models) }, screen.busy, screen.error,
                    onChange = screen::edit, onBack = screen::cancelEdit, onSave = { screen.save(store) },
                    onReload = replacement?.let { next -> { screen.edit(next) } },
                    skills = shell.botSkills, skillInfo = shell.botSkillInfo, sources = remember(rows, draft.expected?.id) {
                        rows.filterNot { it.record.id == draft.expected?.id }.map { it.record.id to it.record.name }
                    })
            }
        } else {
            Row(Modifier.fillMaxSize()) {
                if (wide || selected == null || state.storageUnavailable) {
                    PersonalBotDirectory(
                        rows, list, selected?.record?.id, state.loading, state.storageUnavailable,
                        query = screen.query, onQuery = { screen.query = it },
                        onRetry = store::reload, onRemote = shell::openRemoteBots,
                        onNew = { shell.leavePersonalBot(); screen.edit(PersonalBotDraft(null)) },
                        onSelect = { shell.leavePersonalBot(); screen.selectedId = it },
                        modifier = if (wide) Modifier.width(360.dp).fillMaxHeight() else Modifier.fillMaxSize(),
                    )
                    if (wide) VerticalDivider()
                }
                if (selected != null && !state.storageUnavailable) {
                    key(selected.record.id) {
                        PersonalBotDetail(selected, onBack = ::back, directoryQuery = screen.query,
                            delegation = {
                                BotWorkspaceAction(selected, store, shell.localBotTurn) { folder ->
                                    shell.requestPersonalBot(selected.record.id, workspace = folder)
                                }
                                BotDesktopAction(selected.record, store)
                                PersonalBotDelegationAction(selected, store, shell.localBotTurn)
                            },
                            onEdit = { shell.leavePersonalBot(); screen.edit(PersonalBotDraft(selected.record)) },
                            onChat = { shell.requestPersonalBot(selected.record.id, it) },
                            onWorkspaceChat = { shell.requestPersonalBot(selected.record.id, workspace = it) },
                            onWorkspace = { shell.openProject(selected.record.id) },
                            onSchedule = { shell.requestPersonalBot(selected.record.id, schedule = true) },
                            onEditSchedule = { shell.requestPersonalBot(selected.record.id, scheduleTaskId = it) },
                            onRemove = { shell.leavePersonalBot(); screen.confirmRemoval(selected.record) })
                    }
                } else if (wide) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        LXIcon(LXIconName.Bot, size = 64.dp, color = LocalPalette.current.text4)
                    }
                }
            }
        }
    }
    if (screen.discarding) {
        BotConfirmation(R.string.connect_discard_action, R.string.local_bot_discard_body,
            onDismiss = { screen.discarding = false }, onConfirm = screen::discard)
    }
    screen.confirmingRemoval?.let { expected ->
        val tasks by BotTaskBoard.shared.rows.collectAsStateWithLifecycle()
        val uid = botAccountUid().orEmpty()
        val impact = remember(tasks, uid, expected, state) { BotTaskBoard.shared.impact(uid, expected.id, state) }
        BotConfirmation(R.string.local_bot_remove, R.string.local_bot_remove_body,
            removesPackage = expected.personalBot?.market != null, impact = impact,
            busy = screen.busy, error = screen.error, onDismiss = { screen.confirmRemoval(null) }, onConfirm = { screen.remove(store) })
    }
}

@Composable
private fun PersonalBotDirectory(
    rows: List<PersonalBotRow>,
    list: LazyListState,
    selectedId: String?,
    loading: Boolean,
    unavailable: Boolean,
    query: String,
    onQuery: (String) -> Unit,
    onRetry: () -> Unit,
    onRemote: () -> Unit,
    onNew: () -> Unit,
    onSelect: (String) -> Unit,
    modifier: Modifier,
) {
    val filtered = remember(rows, query) { searchPersonalBots(rows, query) }
    val now = rememberNowMs()
    val scope = rememberCoroutineScope()
    Column(modifier.testTag("bots.personal")) {
        PageTopBar(stringResource(R.string.local_bot_title), onBack = null) {
            if (!loading && !unavailable && rows.isNotEmpty()) {
                BotReachButton()
                IconButton(onClick = onNew, modifier = Modifier.testTag("bots.personal.create")) {
                    LXIcon(LXIconName.Plus, color = LocalPalette.current.accent, contentDescription = stringResource(R.string.local_bot_new))
                }
            }
        }
        BotLocationSwitch(remote = false, onChange = onRemote)
        when {
            unavailable -> TeamsMessageState(stringResource(R.string.local_bot_loading_error),
                action = { Button(onClick = onRetry) { Text(stringResource(R.string.common_retry)) } })
            loading && rows.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            rows.isEmpty() -> Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), contentAlignment = Alignment.Center) {
                TeamsMessageState(stringResource(R.string.local_bot_empty), icon = LXIconName.Bot.materialIcon,
                    fill = false, body = stringResource(R.string.local_bot_empty_body), action = {
                        Button(onClick = onNew, modifier = Modifier.testTag("bots.personal.create")) { Text(stringResource(R.string.local_bot_new)) }
                    })
            }
            else -> {
                BotSearch(query) { onQuery(it); scope.launch { list.scrollToItem(0) } }
                if (filtered.isEmpty()) TeamsMessageState(stringResource(R.string.local_bot_no_results))
                LazyColumn(state = list, modifier = Modifier.fillMaxSize()) {
                    items(filtered, key = { it.bot.record.id }) { match ->
                        val bot = match.bot
                        ListItem(
                            headlineContent = { Text(bot.record.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            leadingContent = { BotAvatar(bot.record.id, size = 40.dp) },
                            supportingContent = {
                                Text(match.title ?: bot.profile.description.ifBlank {
                                    bot.chats.firstOrNull()?.title ?: stringResource(R.string.remote_bot_no_chats)
                                }, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            },
                            trailingContent = {
                                BotActivity(bot.awaiting != null, bot.running != null, bot.lastActivity, now)
                            },
                            colors = ListItemDefaults.colors(containerColor =
                                if (bot.record.id == selectedId) LocalPalette.current.selection else Color.Transparent),
                            modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { onSelect(bot.record.id) }
                                .testTag("bots.personal.${bot.record.id}"),
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun PersonalBotDetail(
    bot: PersonalBotRow,
    onBack: () -> Unit,
    onEdit: () -> Unit,
    onChat: (String?) -> Unit,
    onWorkspace: () -> Unit,
    onSchedule: () -> Unit,
    onRemove: () -> Unit,
    onWorkspaceChat: ((BotChatFolder) -> Unit)? = null,
    onEditSchedule: ((String) -> Unit)? = null,
    directoryQuery: String = "",
    delegation: @Composable () -> Unit = {},
) {
    val now = rememberNowMs()
    val history = rememberBotHistory(bot, onWorkspaceChat != null)
    var search by remember(bot.record.id, directoryQuery) {
        val term = directoryQuery.trim()
        mutableStateOf(if (bot.record.name.contains(term, true) || bot.profile.description.contains(term, true)) "" else term)
    }
    var expanded by remember(bot.record.id) { mutableStateOf(false) }
    val window = remember(history.groups, search, expanded) { botHistoryWindow(history.groups, search, expanded) }
    Column(Modifier.fillMaxSize().testTag("bots.personal.detail")) {
        PageTopBar(bot.record.name, onBack) {
            IconButton(onClick = onEdit, modifier = Modifier.testTag("bots.personal.edit")) {
                LXIcon(LXIconName.Edit, contentDescription = stringResource(R.string.local_bot_edit))
            }
        }
        LazyColumn(Modifier.testTag("bots.personal.history"), contentPadding = PaddingValues(bottom = 24.dp)) {
            item {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    BotAvatar(bot.record.id, size = 56.dp)
                    if (bot.profile.description.isNotEmpty()) Text(bot.profile.description, textAlign = TextAlign.Center)
                    val model = bot.profile.model.ifBlank { stringResource(R.string.settings_provider_default_model) }
                    Text(listOfNotNull(model, permissionModeLabel(bot.profile.permissionMode)).joinToString(" · "),
                        style = MaterialTheme.typography.bodySmall, color = LocalPalette.current.text2, textAlign = TextAlign.Center)
                    Button(onClick = { onChat(null) }, modifier = Modifier.fillMaxWidth().testTag("bots.personal.newChat")) {
                        Text(stringResource(R.string.remote_bot_new_chat))
                    }
                }
                SettingsRow(stringResource(R.string.local_bot_workspace), icon = LXIconName.Folder, onTap = onWorkspace)
                SettingsRow(stringResource(R.string.local_bot_schedule), icon = LXIconName.Clock, onTap = onSchedule)
                if (onEditSchedule != null) PersonalBotSchedules(bot.record.id, onEditSchedule)
                BotMemoryAction(bot.record)
                bot.profile.market?.let {
                    BotMarketExamples(it.examples)
                    BotMarketSourceRow(it)
                    BotMarketCopyAction(it.listingId, null, enabled = true, installed = bot) {}
                }
                delegation()
                PersonalBotTeamAction(bot)
                PersonalBotMarketAction(bot)
                Text(stringResource(R.string.local_bot_chats), Modifier.padding(16.dp), style = MaterialTheme.typography.titleSmall)
                if (history.failed) {
                    Text(stringResource(R.string.bot_access_error), Modifier.padding(horizontal = 16.dp))
                    TextButton(onClick = { botFolderChanges.value++ }) { Text(stringResource(R.string.common_retry)) }
                } else if (history.groups.isEmpty()) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
            if (history.groups.isNotEmpty() && (bot.chats.isNotEmpty() || search.isNotEmpty())) {
                item { BotSearch(search, history = true) { search = it } }
                if (window.groups.isEmpty()) item {
                    Text(stringResource(R.string.local_bot_no_results), Modifier.padding(16.dp))
                }
            }
            for (group in window.groups) {
                if (history.groups.size > 1) item { BotHistoryHeader(group, onWorkspaceChat) }
                if (group.chats.isEmpty()) item {
                    Text(stringResource(R.string.remote_bot_no_chats), Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                        style = MaterialTheme.typography.bodyMedium, color = LocalPalette.current.text2)
                }
                items(group.chats, key = { it.sessionId }) { chat ->
                    ListItem(
                        headlineContent = { Text(chat.title.ifBlank { stringResource(R.string.remote_untitled) }, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                        trailingContent = {
                            BotActivity(chat.sessionId == bot.awaiting, chat.sessionId == bot.running, chat.updatedAtEpochMillis, now)
                        },
                        leadingContent = { LXIcon(LXIconName.Message, size = 20.dp) },
                        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                        modifier = Modifier.fillMaxWidth().clickable(enabled = !group.removed, role = Role.Button) { onChat(chat.sessionId) }
                            .testTag("bots.personal.session.${chat.sessionId}"),
                    )
                }
            }
            if (window.expandable) item {
                TextButton(onClick = { expanded = !expanded }, modifier = Modifier.padding(horizontal = 8.dp)
                    .testTag("bots.history.expand")) {
                    Text(if (expanded) stringResource(R.string.chat_tool_show_less)
                        else stringResource(R.string.mobile_bots_show_more_fmt, window.hidden))
                }
            }
            item {
                SettingsRow(stringResource(R.string.local_bot_remove), Modifier.padding(top = 16.dp),
                    danger = true, isLast = true, chevron = false, onTap = onRemove)
            }
        }
    }
}

@Composable
private fun BotActivity(awaiting: Boolean, running: Boolean, time: Long?, now: Long) {
    val status = when {
        awaiting -> stringResource(R.string.remote_status_requires_action)
        running -> stringResource(R.string.remote_status_running)
        else -> listTimeText(time, now)
    }
    Text(status, color = if (awaiting || running) LocalPalette.current.accent else LocalPalette.current.text3,
        style = MaterialTheme.typography.labelSmall)
}

@Composable
private fun BotConfirmation(
    title: Int, body: Int, busy: Boolean = false, error: Int? = null, removesPackage: Boolean = false,
    impact: BotTaskBoard.Impact? = null, onDismiss: () -> Unit, onConfirm: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(title)) },
        text = {
            Column {
                Text(stringResource(body))
                if (removesPackage) Text(stringResource(R.string.local_bot_market_remove_hint))
                if (impact != null) {
                    Text(stringResource(R.string.bot_remove_tasks))
                    Text(stringResource(R.string.bot_tasks_received) + " · " + impact.received + "   " +
                        stringResource(R.string.bot_tasks_sent) + " · " + impact.sent)
                }
                error?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            TextButton(onClick = onConfirm, enabled = !busy, modifier = Modifier.testTag("bots.personal.confirm")) {
                Text(stringResource(title), color = MaterialTheme.colorScheme.error)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss, enabled = !busy) { Text(stringResource(R.string.common_cancel)) } },
    )
}
