package com.lingxi.code.project

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CornerSize
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.components.UiTags
import com.lingxi.code.components.blockTouchesBehind
import com.lingxi.code.components.tint
import com.lingxi.code.model.Cron
import com.lingxi.code.model.Project
import com.lingxi.code.model.ProjectSession
import com.lingxi.code.model.SessionMode
import com.lingxi.code.settings.SettingsRow
import com.lingxi.code.settings.SettingsSection
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme

/**
 * Pinned projects first (most recently pinned on top), then by latest activity
 * — the newest session, or the project's own update time when it has none —
 * then by name. PURE, so the order is unit-testable on the plain JVM.
 *
 * [pinnedAtEpochMillis] is keyed by the workspace key (`project.<id>`) the
 * drawer used for workspace pins, so pins made before this page existed keep
 * their meaning.
 */
internal fun sortProjectsForList(
    projects: List<Project>,
    pinnedAtEpochMillis: (String) -> Long?,
): List<Project> = projects.sortedWith(
    compareByDescending<Project> { pinnedAtEpochMillis(projectWorkspaceKey(it.id)) != null }
        .thenByDescending { pinnedAtEpochMillis(projectWorkspaceKey(it.id)) ?: Long.MIN_VALUE }
        .thenByDescending { project ->
            maxOf(
                project.updatedAtEpochMillis,
                project.sessions.maxOfOrNull(ProjectSession::updatedAtEpochMillis) ?: 0L,
            )
        }
        .thenBy(String.CASE_INSENSITIVE_ORDER) { it.name }
        .thenBy { it.id },
)

internal fun projectWorkspaceKey(projectId: String): String = "project.$projectId"

internal fun projectSessionRowKey(session: ProjectSession): String =
    "session/${session.mode}/${session.id}/${session.transcriptPath.orEmpty()}"

/** The project's Code sessions, newest first. Its Chat sessions are on the Chat page. */
internal fun projectCodeSessions(project: Project): List<ProjectSession> =
    project.sessions
        .filter { it.mode == SessionMode.Code }
        .sortedByDescending(ProjectSession::updatedAtEpochMillis)

/**
 * One project's page: start a Code session here, the project's Code
 * sessions, its scheduled tasks, and the project management actions
 * that used to live on the drawer's workspace cards.
 */
@Composable
fun ProjectPage(
    project: Project,
    crons: List<Cron>,
    activeSession: String,
    onBack: () -> Unit,
    onNewSession: () -> Unit,
    onOpenSession: (ProjectSession) -> Unit,
    onOpenCron: (String) -> Unit,
    onReimport: () -> Unit,
    onExport: () -> Unit,
    onReauthorize: () -> Unit,
    onRecoverAuthoring: (() -> Unit)? = null,
    canStartAuthoring: () -> Boolean = { false },
    modifier: Modifier = Modifier,
) {
    val t = LingXiTheme.palette
    var requiresCode by remember { mutableStateOf(false) }
    val sessions = remember(project) { projectCodeSessions(project) }
    Column(
        modifier = modifier
            .fillMaxSize()
            .background(t.groupedBackground)
            .blockTouchesBehind()
            .windowInsetsPadding(WindowInsets.systemBars)
            .testTag(UiTags.PROJECT_PAGE),
    ) {
        PageTopBar(title = project.name, onBack = onBack)
        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(16.dp),
        ) {
            if (project.desc.isNotBlank()) item(key = "description") {
                Text(project.desc, color = t.text4, style = androidx.compose.material3.MaterialTheme.typography.bodySmall, modifier = Modifier.padding(bottom = 12.dp))
            }
            item(key = "actions") {
                // The one primary action: a new conversation in this project.
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clip(LXRadius.field)
                        .background(t.accent)
                        .testTag(UiTags.PROJECT_NEW_SESSION)
                        .clickable(onClick = onNewSession)
                        .padding(vertical = 13.dp),
                ) {
                    LXIcon(name = LXIconName.Edit, size = 16.dp, color = androidx.compose.material3.MaterialTheme.colorScheme.onPrimary, stroke = 1.9f)
                    Text(
                        stringResource(R.string.chat_new_chat),
                        color = androidx.compose.material3.MaterialTheme.colorScheme.onPrimary,
                        style = androidx.compose.material3.MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                onRecoverAuthoring?.let { recover ->
                    TextButton(onClick = { if (canStartAuthoring()) recover() else requiresCode = true }) {
                        Text(stringResource(R.string.local_app_authoring_recover))
                    }
                }
            }
            item(key = "sessions-top") { Box(Modifier.size(14.dp)) }
            if (sessions.isEmpty()) {
                item(key = "empty") {
                    Text(
                        text = stringResource(R.string.drawer_no_sessions),
                        color = t.text4,
                        style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(vertical = 10.dp),
                    )
                }
            } else {
                itemsIndexed(
                    sessions,
                    key = { _, session -> projectSessionRowKey(session) },
                    contentType = { _, _ -> "session" },
                ) { index, session ->
                    val first = index == 0
                    val last = index == sessions.lastIndex
                    val corners = androidx.compose.material3.MaterialTheme.shapes.large
                    val square = CornerSize(0.dp)
                    val shape = corners.copy(
                        topStart = if (first) corners.topStart else square,
                        topEnd = if (first) corners.topEnd else square,
                        bottomStart = if (last) corners.bottomStart else square,
                        bottomEnd = if (last) corners.bottomEnd else square,
                    )
                    SettingsRow(
                        label = session.title,
                        sub = stringResource(R.string.drawer_project_session_meta, session.activity, session.msgs),
                        chevron = false,
                        isLast = last,
                        onTap = { onOpenSession(session) },
                        modifier = Modifier
                            .padding(bottom = if (last) 22.dp else 0.dp)
                            .clip(shape)
                            .background(t.groupedSurface)
                            .testTag(UiTags.homeSession(session.id))
                            .background(if (session.id == activeSession) t.selection else androidx.compose.ui.graphics.Color.Transparent),
                    )
                }
            }

            if (crons.isNotEmpty()) item(key = "schedules") {
                Spacer16()
                SettingsSection(label = stringResource(R.string.project_page_crons)) {
                    crons.forEachIndexed { index, cron ->
                        SettingsRow(
                            label = cron.title,
                            sub = cron.desc.takeIf(String::isNotBlank),
                            icon = LXIconName.Clock,
                            isLast = index == crons.lastIndex,
                            onTap = { onOpenCron(cron.id) },
                        )
                    }
                }
            }

            if (project.storageKind == "saf-mirror") item(key = "management") {
                Spacer16()
                // `syncState` is the untranslated enum label of the sync state;
                // only the rendered button text is localized.
                val authorizationLost = project.syncState == "外部目录授权失效"
                SettingsSection(label = stringResource(R.string.project_page_manage)) {
                    SettingsRow(
                        label = stringResource(
                            if (authorizationLost) R.string.drawer_reauthorize else R.string.drawer_reimport,
                        ),
                        icon = LXIconName.Folder,
                        onTap = if (authorizationLost) onReauthorize else onReimport,
                    )
                    SettingsRow(
                        label = stringResource(R.string.drawer_export_back),
                        icon = LXIconName.Share,
                        isLast = true,
                        onTap = onExport,
                    )
                }
            }
        }
    }
    com.lingxi.code.apps.RequiresCodeDialog(requiresCode) { requiresCode = false }
}

@Composable
private fun Spacer16() {
    Box(Modifier.size(16.dp))
}
