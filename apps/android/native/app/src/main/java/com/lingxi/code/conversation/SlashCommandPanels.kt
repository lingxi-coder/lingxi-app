package com.lingxi.code.conversation

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LingXiTheme

@Composable
private fun CommandSurface(title: String, maxHeight: Dp, onClose: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    val t = LingXiTheme.palette
    Column(Modifier.fillMaxWidth().padding(bottom = 8.dp).heightIn(max = maxHeight)
        .background(t.surface, RoundedCornerShape(16.dp))
        .border(.5.dp, t.borderStrong, RoundedCornerShape(16.dp))) {
        Row(Modifier.fillMaxWidth().padding(start = 14.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(title, color = t.text, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            IconButton(onClick = onClose) { LXIcon(LXIconName.X, size = 18.dp, color = t.text3, contentDescription = stringResource(R.string.common_close)) }
        }
        content()
    }
}

@Composable
internal fun SlashCommandResultPanel(output: ConversationCommandOutput, maxHeight: Dp, onClose: () -> Unit) {
    val t = LingXiTheme.palette
    CommandSurface(output.command.ifBlank { stringResource(R.string.slash_command_output_title) }, maxHeight, onClose) {
        SelectionContainer(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())
            .padding(horizontal = 14.dp).semantics { liveRegion = if (output.isError) LiveRegionMode.Assertive else LiveRegionMode.Polite }
            .testTag("composer.command-result")) {
            Text(output.text, color = if (output.isError) t.danger else t.text2, style = MaterialTheme.typography.bodySmall)
        }
        Text(stringResource(R.string.slash_result_temporary), color = t.text3, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(14.dp))
    }
}

@Composable
internal fun SlashCommandSuggestionPanel(commands: List<ConversationSlashCommand>, maxHeight: Dp, selectedIndex: Int, onSelect: (ConversationSlashCommand) -> Unit, onClose: () -> Unit) {
    val t = LingXiTheme.palette
    val listState = rememberLazyListState()
    LaunchedEffect(commands, selectedIndex) {
        if (selectedIndex == 0 || listState.layoutInfo.visibleItemsInfo.none { it.index == selectedIndex }) {
            listState.scrollToItem(selectedIndex)
        }
    }
    CommandSurface(stringResource(R.string.slash_commands_title), maxHeight, onClose) {
        LazyColumn(Modifier.weight(1f, fill = false).testTag("composer.slash-command-list"), state = listState, contentPadding = PaddingValues(6.dp)) {
            items(commands, key = { it.name }) { command ->
                Column(Modifier.fillMaxWidth()
                    .background(if (commands.getOrNull(selectedIndex) == command) t.selection else t.surface, RoundedCornerShape(12.dp))
                    .clickable { onSelect(command) }.padding(horizontal = 10.dp, vertical = 8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("/${command.name}", color = t.text, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                        Text(stringResource(when (command.messagePlacement()) {
                            SlashMessagePlacement.Messages -> R.string.slash_placement_messages
                            SlashMessagePlacement.Temporary -> R.string.slash_placement_temporary
                            SlashMessagePlacement.Conditional -> R.string.slash_placement_conditional
                        }), color = t.text3, style = MaterialTheme.typography.bodySmall)
                    }
                    val description = command.menuDescription ?: command.description
                    if (description.isNotBlank()) Text(description, color = t.text3, style = MaterialTheme.typography.bodySmall, maxLines = 2)
                    command.argumentHint?.let { Text(it, color = t.text4, style = MaterialTheme.typography.bodySmall, maxLines = 1) }
                }
            }
        }
    }
}

internal data class MentionChoices(val rows: List<MentionEntry>, val loading: Boolean)

@Composable
internal fun rememberMentionChoices(
    context: ComposerMentionContext,
    mention: ActiveMention,
    filesOnly: Boolean,
    goalAvailable: Boolean,
    allowGoal: Boolean,
): MentionChoices {
    val query = mention.query.trim()
    var catalog by remember(context) { mutableStateOf<List<MentionEntry>?>(null) }
    LaunchedEffect(context) { catalog = context.catalog() }
    val searchFiles = filesOnly || query.isNotEmpty()
    var files by remember(context, query, searchFiles) { mutableStateOf<List<MentionEntry>?>(null) }
    LaunchedEffect(context, query, searchFiles) {
        if (searchFiles) {
            kotlinx.coroutines.delay(120)
            files = context.files(query)
        }
    }
    val actions = buildList {
        add(MentionEntry(MentionKind.Files, stringResource(R.string.composer_mentions_files)))
        add(MentionEntry(MentionKind.Attach, stringResource(R.string.composer_add_attachment)))
        if (goalAvailable) add(MentionEntry(MentionKind.Goal, stringResource(R.string.composer_mentions_goal),
            detail = "/goal", enabled = allowGoal))
        add(MentionEntry(MentionKind.Plan, stringResource(R.string.composer_mentions_plan),
            detail = "/plan", enabled = context.canEnablePlan))
    }
    val entries = if (filesOnly) emptyList() else (actions + catalog.orEmpty()).filter { it.matches(query) }
    return MentionChoices(entries + files.orEmpty(), (!filesOnly && catalog == null) || (searchFiles && files == null))
}

@Composable
internal fun ComposerMentionPanel(
    choices: MentionChoices, maxHeight: Dp, selectedIndex: Int,
    onSelect: (MentionEntry) -> Unit, onClose: () -> Unit,
    search: String?, onSearch: (String) -> Unit,
) {
    val t = LingXiTheme.palette
    val listState = rememberLazyListState()
    LaunchedEffect(choices.rows, selectedIndex) {
        if (choices.rows.isNotEmpty() && (selectedIndex == 0 ||
            listState.layoutInfo.visibleItemsInfo.none { it.index == selectedIndex })) listState.scrollToItem(selectedIndex)
    }
    CommandSurface(stringResource(R.string.composer_mentions_title), if (search == null) maxHeight else maxHeight.coerceAtLeast(180.dp), onClose) {
        if (search != null) {
            androidx.compose.foundation.text.BasicTextField(
                value = search, onValueChange = onSearch, singleLine = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = t.text),
                cursorBrush = androidx.compose.ui.graphics.SolidColor(t.accent),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp)
                    .background(t.selection, RoundedCornerShape(10.dp)).padding(10.dp)
                    .testTag("composer.mentions.search"),
                decorationBox = { field ->
                    Box {
                        if (search.isEmpty()) Text(stringResource(R.string.composer_mentions_files),
                            style = MaterialTheme.typography.bodyMedium, color = t.text3)
                        field()
                    }
                },
            )
        }
        LazyColumn(Modifier.weight(1f, fill = false).testTag("composer.mentions"), state = listState, contentPadding = PaddingValues(6.dp)) {
            items(choices.rows, key = { it.kind.name + ":" + it.target }) { row ->
                Column(Modifier.fillMaxWidth().background(
                    if (choices.rows.getOrNull(selectedIndex) == row) t.selection else t.surface, RoundedCornerShape(12.dp))
                    .clickable(enabled = row.enabled) { onSelect(row) }.padding(horizontal = 10.dp, vertical = 8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(row.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold,
                            color = if (row.enabled) t.text else t.text4, modifier = Modifier.weight(1f), maxLines = 1)
                        val kind = when (row.kind) {
                            MentionKind.Plugin -> R.string.composer_mentions_plugins
                            MentionKind.Skill -> R.string.settings_title_skills
                            MentionKind.File -> R.string.composer_mentions_files
                            else -> null
                        }
                        if (kind != null) Text(stringResource(kind), color = t.text3, style = MaterialTheme.typography.bodySmall)
                    }
                    if (row.detail.isNotEmpty()) Text(row.detail, color = t.text3, style = MaterialTheme.typography.bodySmall, maxLines = 2)
                }
            }
            if (choices.loading || choices.rows.isEmpty()) item {
                Text(stringResource(if (choices.loading) R.string.remote_loading else R.string.composer_mentions_empty),
                    color = t.text3, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(10.dp))
            }
        }
    }
}
