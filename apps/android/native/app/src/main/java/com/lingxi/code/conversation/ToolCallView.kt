package com.lingxi.code.conversation

import androidx.annotation.StringRes
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.clickable
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lingxi.code.R
import com.lingxi.code.components.UiTags
import com.lingxi.code.theme.LingXiTheme

/**
 * One tool call, rendered from the engine's PRE-DERIVED presentation.
 *
 * Headers share the transcript's leading edge. Expanded commands, output and
 * status appear in a separate rounded detail surface beneath the header.
 *
 * This composable NEVER touches `input_json` / `result_json`. Everything it
 * shows arrives on the wire already derived once, engine-side; re-deriving it
 * here is the four-way drift this whole change exists to delete. The one
 * exception is [ToolCallUi.syntheticShellCommand] — locally known command text
 * for a synthetic shell row that has no engine start event.
 *
 * ### Collapse state is NOT held here
 *
 * [expanded] is passed in and [onToggleExpanded] is hoisted all the way to
 * `ChatState.expandedToolCalls`. Both surfaces that render this — the transcript
 * `LazyColumn` and the run timeline's row list — RECYCLE their rows, so a
 * `rememberSaveable` here would silently lose the user's expansion the moment
 * the row scrolled out of view.
 */
@Composable
internal fun ToolCallView(
    call: ToolCallUi,
    expanded: Boolean,
    onToggleExpanded: () -> Unit,
    modifier: Modifier = Modifier,
    /** Trailing metadata for the LIVE timeline (elapsed time). Null in the transcript. */
    trailing: String? = null,
) {
    if (call.questionAnswers != null && call.status == AgentToolStatus.Completed) {
        AnsweredQuestionsView(call.questionAnswers, !expanded, onToggleExpanded, modifier)
        return
    }
    if (call.localApp != null && call.status == AgentToolStatus.Completed) {
        LocalAppCard(call.localApp, modifier)
        return
    }
    if (call.planMarkdown != null) {
        PlanDocumentCard(call.planMarkdown, call.status == AgentToolStatus.Running)
        return
    }
    val hasImages = call.status == AgentToolStatus.Completed && call.images.isNotEmpty()
    val open = if (hasImages) !expanded else expanded
    val t = LingXiTheme.palette
    val display = call.display
    val denial = toolDenialPresentation(call.status == AgentToolStatus.Failed, display?.headline, display?.body)
    val title = if (denial != null) stringResource(if (denial.autoReview) R.string.tool_denied_auto_review else R.string.tool_denied) else toolCallTitle(call)
    val isSkill = call.header?.verb == ToolVerbUi.Skill || call.tool.equals("Skill", ignoreCase = true)
    val requiresCode = display != null && isLocalAppCodeRequired(call.tool, call.status, display.headline, display.body)
    val headline = if (requiresCode) stringResource(R.string.local_app_development_requires_code)
        else display?.let { resultHeadline(it) }
    val statusLabel = toolCallStatusLabel(call.status)
    val disclosureState = stringResource(if (open) R.string.chat_run_collapse else R.string.chat_run_expand)
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val hovered by interaction.collectIsHoveredAsState()
    val collapsible = hasImages || denial != null || (display != null && display.hasExpandableContent)
    val headlineInTitle = call.tool == "LocalApp" && call.status != AgentToolStatus.Failed &&
        (call.header?.primary == null || call.header.primary == headline)
    val collapsedImage = denial == null && collapsible && !open &&
        call.status == AgentToolStatus.Completed && isImageInspectionTool(call.tool)
    val rowTitle = if (hasImages || collapsedImage) {
        stringResource(R.string.chat_tool_group_image_done)
    } else if (denial == null && !collapsible && !requiresCode && headline != null && !headlineInTitle) "$title · $headline" else title
    val showsContent = collapsible && open

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(
            // Announce the status alongside the title, independently of its icon.
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .then(if (collapsible) Modifier.clickable(interactionSource = interaction, indication = LocalIndication.current, onClick = onToggleExpanded) else Modifier)
                .then(if (collapsible) Modifier.testTag(UiTags.TOOL_CALL_TOGGLE) else Modifier)
                .semantics(mergeDescendants = true) {
                    contentDescription = "$statusLabel $rowTitle"
                    if (collapsible) {
                        role = Role.Button
                        stateDescription = disclosureState
                    }
                },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (call.status == AgentToolStatus.Running) {
                androidx.compose.material3.CircularProgressIndicator(
                    modifier = Modifier.size(18.dp), color = t.text3, strokeWidth = 1.5.dp,
                )
            } else if (hasImages) {
                Icon(Icons.Outlined.Image, contentDescription = null, tint = t.text3, modifier = Modifier.size(18.dp))
            } else {
                com.lingxi.code.components.LXIcon(if (denial != null) com.lingxi.code.components.LXIconName.ShieldTerminal else toolIconName(call.header?.verb, call.tool),
                    size = 18.dp, color = if (denial != null) (if (t.isDark) Color(0xFFE9A56B) else Color(0xFFA64212)) else if (call.status == AgentToolStatus.Failed) t.danger else t.text3)
            }
            Spacer(Modifier.width(9.dp))
            Column(modifier = Modifier.weight(1f, fill = false)) {
                Text(
                    text = rowTitle,
                    color = if ((open && !hasImages) || focused || hovered) t.text else if (isSkill) t.text2 else t.text3,
                    fontSize = 13.sp,
                    fontWeight = if (isSkill) FontWeight.Normal else FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (isSkill && headline != null && collapsible) {
                    Text(headline, color = if (call.status == AgentToolStatus.Failed) t.danger else t.text3,
                        fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (denial == null && (call.status == AgentToolStatus.Failed || call.status == AgentToolStatus.Cancelled)) {
                Spacer(Modifier.width(9.dp))
                Text(statusLabel, color = toolCallStatusColor(call.status), fontSize = 12.sp, maxLines = 1)
            }
            if (collapsible) {
                Spacer(Modifier.width(9.dp))
                com.lingxi.code.components.LXIcon(
                    if (open) com.lingxi.code.components.LXIconName.Chevron else com.lingxi.code.components.LXIconName.ChevronR,
                    modifier = Modifier.alpha(if ((open && !hasImages) || focused || hovered) 1f else 0.75f),
                    size = 16.dp, color = t.text3,
                    contentDescription = null,
                )
            }
            trailing?.let {
                Spacer(Modifier.width(8.dp))
                Text(
                    text = it,
                    color = toolCallStatusColor(call.status),
                    fontSize = androidx.compose.material3.MaterialTheme.typography.labelMedium.fontSize,
                )
            }
        }

        if (headline != null && !isSkill && requiresCode) {
            Row(verticalAlignment = Alignment.Top) {
                Text(
                    text = "⎿",
                    color = t.text4,
                    fontSize = androidx.compose.material3.MaterialTheme.typography.bodySmall.fontSize,
                    fontFamily = FontFamily.Monospace,
                    modifier = Modifier.width(16.dp),
                )
                Text(
                    text = headline,
                    color = if (call.status == AgentToolStatus.Failed) t.danger else t.text2,
                    fontSize = androidx.compose.material3.MaterialTheme.typography.bodySmall.fontSize,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        if (showsContent && hasImages) {
            Row(Modifier.padding(start = 9.dp).drawBehind {
                drawLine(t.border, Offset.Zero, Offset(0f, size.height), 1.dp.toPx())
            }.padding(start = 16.dp)) {
                ToolImageThumbnails(call)
            }
        } else if (showsContent) ToolResultContent(call)

    }
}

/**
 * The localized header line — `修改(src/host.rs)`.
 *
 * Composed from [toolVerbLabel] + `primary` + `qualifier`, NOT from the
 * pre-composed English [ToolHeaderUi.title]: `title` exists for surfaces that do
 * not localize.
 */
@Composable
internal fun toolCallTitle(call: ToolCallUi): String {
    if (call.tool == "LocalApp") {
        val argument = call.header?.primary ?: call.display?.takeIf { call.status != AgentToolStatus.Failed }?.let { resultHeadline(it) }
        return listOfNotNull(stringResource(R.string.chat_local_app_kind), argument).joinToString(" ")
    }
    val header = call.header ?: return call.tool
    return composeToolTitle(
        label = toolVerbLabel(header),
        primary = header.primary,
        qualifier = header.qualifier,
    )
}

/**
 * The localized verb — or the engine's OVERRIDE, verbatim, when it set one.
 *
 * The engine picks a label in this precedence (`tool_display/header.rs`): an
 * arm's explicit override, else the verb's English label, else the raw tool
 * name. An override is a proper noun no catalog key can express — `REPL`,
 * `Web Search`, a subagent type — and translating it away is a WRONG label, not
 * a missing translation: `WebSearch` and `WebFetch` share [ToolVerbUi.Fetch] and
 * are told apart by nothing else, and a `Task` loses which agent ran.
 *
 * So: a label equal to the verb's canonical English is the engine's default and
 * gets localized; anything else survives as sent. [ToolVerbUi.Generic] has no
 * canonical English by design (its label IS the tool name) and [ToolVerbUi.Shell]
 * is decided by [ToolHeaderUi.count] instead — see below.
 *
 * Mirrors iOS `ToolDisplayText.verbLabel`. Both sides hand-copy [canonicalVerbEnglish]
 * from `ToolVerb::english()`; an engine-side `label_overridden` flag on the wire
 * would delete both copies, and is the better fix once that DTO can change.
 */
@Composable
internal fun toolVerbLabel(header: ToolHeaderUi): String {
    val key = toolVerbLabelRes(header) ?: return header.label
    val count = header.count
    return if (header.verb == ToolVerbUi.Shell && count != null) {
        stringResource(key, count)
    } else {
        stringResource(key)
    }
}

/**
 * The catalog key [toolVerbLabel] should render, or `null` when the engine's
 * own [ToolHeaderUi.label] must be shown verbatim instead.
 *
 * PURE, so the whole decision — which is the part that can be WRONG — is
 * testable on the plain JVM without a Compose runtime.
 */
@StringRes
internal fun toolVerbLabelRes(header: ToolHeaderUi): Int? = when (header.verb) {
    // `Bash`/`Shell`/`PowerShell` carry a count; `REPL` shares the verb, sets no
    // count and overrides the label. `count ?: 1` used to fabricate
    // "Running 1 shell command…" for a call that ran no shell command at all.
    ToolVerbUi.Shell -> R.string.chat_tool_verb_shell_label.takeIf { header.count != null }
    // No catalog key by design — the raw tool name IS the label.
    ToolVerbUi.Generic -> null
    else -> verbCatalogKey(header.verb)?.takeIf { header.label == canonicalVerbEnglish(header.verb) }
}

/**
 * The verb's own English label, mirroring Rust `ToolVerb::english()`.
 *
 * `null` where the engine has no canonical English to compare against:
 * [ToolVerbUi.Generic] (the tool name is the label) and [ToolVerbUi.Shell]
 * (whose `Bash` arm overrides the label as well, so [toolVerbLabelRes] keys off
 * `count` instead). `null` never equals a non-null `label`, so both fall
 * through to the engine's string.
 */
internal fun canonicalVerbEnglish(verb: ToolVerbUi): String? = when (verb) {
    ToolVerbUi.Update -> "Update"
    ToolVerbUi.Create -> "Write"
    ToolVerbUi.Read -> "Read"
    ToolVerbUi.Search -> "Search"
    ToolVerbUi.Output -> "Output"
    ToolVerbUi.Kill -> "Kill"
    ToolVerbUi.Fetch -> "Fetch"
    ToolVerbUi.Task -> "Task"
    ToolVerbUi.Todo -> "Update Todos"
    ToolVerbUi.Skill -> "Skill"
    ToolVerbUi.Shell, ToolVerbUi.Generic -> null
}

/**
 * The catalog entry for a verb the engine did NOT override. `null` for the two
 * verbs that have none — [ToolVerbUi.Shell] is COUNTED (its key takes a `%d`
 * argument, so it may only be resolved through the counted branch above) and
 * [ToolVerbUi.Generic] has no catalog entry at all.
 */
@StringRes
private fun verbCatalogKey(verb: ToolVerbUi): Int? = when (verb) {
    ToolVerbUi.Update -> R.string.chat_tool_verb_update
    ToolVerbUi.Create -> R.string.chat_tool_verb_create
    ToolVerbUi.Read -> R.string.chat_tool_verb_read
    ToolVerbUi.Search -> R.string.chat_tool_verb_search
    ToolVerbUi.Output -> R.string.chat_tool_verb_output
    ToolVerbUi.Kill -> R.string.chat_tool_verb_kill
    ToolVerbUi.Fetch -> R.string.chat_tool_verb_fetch
    ToolVerbUi.Task -> R.string.chat_tool_verb_task
    ToolVerbUi.Todo -> R.string.chat_tool_verb_todo
    ToolVerbUi.Skill -> R.string.chat_tool_verb_skill
    ToolVerbUi.Shell, ToolVerbUi.Generic -> null
}

/** `label(primary)qualifier` — the same shape the engine's `title` uses. PURE. */
internal fun composeToolTitle(label: String, primary: String?, qualifier: String?): String =
    buildString {
        append(label)
        if (!primary.isNullOrEmpty()) {
            append('(')
            append(primary)
            append(')')
        }
        if (!qualifier.isNullOrEmpty()) append(qualifier)
    }

/**
 * The localized `⎿` headline.
 *
 * [ToolResultDisplayUi.headlineKind] + [ToolResultDisplayUi.headlineArgs] are the
 * localizable form; the English [ToolResultDisplayUi.headline] is the fallback
 * and, for [HeadlineKindUi.Failed] / [HeadlineKindUi.Plain], the ONLY form —
 * those two carry a free-text message that has no catalog key.
 */
@Composable
internal fun resultHeadline(display: ToolResultDisplayUi): String? {
    val kind = display.headlineKind ?: return display.headline
    fun arg(index: Int): Int = display.headlineArgs.getOrElse(index) { 0 }
    return when (kind) {
        HeadlineKindUi.Added -> stringResource(R.string.chat_result_added_label, arg(0))
        HeadlineKindUi.Removed -> stringResource(R.string.chat_result_removed_label, arg(0))
        HeadlineKindUi.AddedRemoved ->
            stringResource(R.string.chat_result_added_removed_label, arg(0), arg(1))
        HeadlineKindUi.LinesRead -> stringResource(R.string.chat_result_lines_read_label, arg(0))
        HeadlineKindUi.LinesReadPartial ->
            stringResource(R.string.chat_result_lines_read_partial_label, arg(0), arg(1))
        HeadlineKindUi.FilesFound -> stringResource(R.string.chat_result_files_found_label, arg(0))
        HeadlineKindUi.FilesFoundTruncated ->
            stringResource(R.string.chat_result_files_found_truncated_label, arg(0))
        HeadlineKindUi.LinesFound -> stringResource(R.string.chat_result_lines_found_label, arg(0))
        HeadlineKindUi.MatchesFound ->
            stringResource(R.string.chat_result_matches_found_label, arg(0))
        HeadlineKindUi.Interrupted -> stringResource(R.string.chat_result_interrupted)
        HeadlineKindUi.NoContent -> stringResource(R.string.chat_result_no_content)
        // Free text from the engine — no catalog key exists, by design.
        HeadlineKindUi.Failed, HeadlineKindUi.Plain -> display.headline
    }
}

/** The spoken status word — the colored dot alone tells a screen reader nothing. */
@Composable
internal fun toolCallStatusLabel(status: AgentToolStatus): String = when (status) {
    AgentToolStatus.Unknown -> stringResource(R.string.voice_permission_unknown_label)
    AgentToolStatus.Running -> stringResource(R.string.chat_status_running)
    AgentToolStatus.Completed -> stringResource(R.string.chat_tool_status_completed)
    AgentToolStatus.Failed -> stringResource(R.string.chat_status_failed)
    AgentToolStatus.Cancelled -> stringResource(R.string.chat_status_cancelled)
}

@Composable
internal fun toolCallStatusColor(status: AgentToolStatus): Color {
    val t = LingXiTheme.palette
    return when (status) {
        AgentToolStatus.Unknown -> t.text4
        AgentToolStatus.Running -> t.text3
        AgentToolStatus.Completed -> t.ok
        AgentToolStatus.Failed -> t.danger
        AgentToolStatus.Cancelled -> t.text4
    }
}

@Composable
internal fun ToolResultContent(call: ToolCallUi) {
    val display = call.display ?: return
    val t = LingXiTheme.palette
    val denial = toolDenialPresentation(call.status == AgentToolStatus.Failed, display.headline, display.body)
    val requiresCode = isLocalAppCodeRequired(call.tool, call.status, display.headline, display.body)
    val localizedRefusal = if (requiresCode) stringResource(R.string.local_app_development_requires_code) else null
    val isSkill = call.header?.verb == ToolVerbUi.Skill || call.tool.equals("Skill", ignoreCase = true)
    val clipboard = LocalClipboardManager.current
    val shell = call.header?.verb == ToolVerbUi.Shell || call.tool.equals("Shell", ignoreCase = true)
    ToolDetailPanel(
        label = if (shell) "Shell" else if (isSkill) stringResource(R.string.chat_tool_verb_skill) else call.header?.label ?: call.tool,
        modifier = Modifier.testTag("conversation.tool-detail.${call.id}"),
        footer = {
            if (denial != null) {
                if (shell) Text(stringResource(R.string.tool_denied_exit_unknown), color = t.text3, fontSize = 12.sp)
            } else {
                com.lingxi.code.components.LXIcon(
                    when (call.status) {
                        AgentToolStatus.Unknown -> com.lingxi.code.components.LXIconName.Clock
                        AgentToolStatus.Completed -> com.lingxi.code.components.LXIconName.Check
                        AgentToolStatus.Failed, AgentToolStatus.Cancelled -> com.lingxi.code.components.LXIconName.X
                        AgentToolStatus.Running -> com.lingxi.code.components.LXIconName.Clock
                    }, size = 13.dp, color = t.text3)
                Text(toolCallStatusLabel(call.status), color = t.text3, fontSize = 12.sp)
            }
        },
    ) {
        if (shell) {
            val command = call.header?.subLine?.let { "${it.prefix} ${it.text}" } ?: call.syntheticShellCommand
            command?.let {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                    Text(it, Modifier.weight(1f), color = t.text2, fontSize = 13.sp, lineHeight = 21.sp, fontFamily = FontFamily.Monospace)
                    if (denial != null) androidx.compose.material3.IconButton(onClick = {
                        clipboard.setText(AnnotatedString(call.header?.subLine?.text ?: call.syntheticShellCommand.orEmpty()))
                    }, modifier = Modifier.size(40.dp)) {
                        com.lingxi.code.components.LXIcon(com.lingxi.code.components.LXIconName.Copy,
                            size = 14.dp, color = t.text3, contentDescription = stringResource(R.string.chat_copy_code))
                    }
                }
            }
        }
        if (denial != null) {
            if (!shell) call.header?.primary?.let { Text(it, color = t.text2, fontSize = 13.sp, fontFamily = FontFamily.Monospace) }
            Text(stringResource(R.string.tool_denied_no_output), color = t.text2, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
        } else {
            display.diff?.takeIf { it.rows.isNotEmpty() }?.let { DiffView(diff = it) }
            display.body?.takeIf { it.isNotEmpty() }?.let { body ->
                if (isSkill && localizedRefusal == null) AIText(markdown = body, compact = true)
                else SelectionContainer { Text(
                    text = localizedRefusal ?: body,
                    color = t.text2,
                    fontSize = androidx.compose.material3.MaterialTheme.typography.bodySmall.fontSize,
                    lineHeight = 21.sp,
                    fontFamily = FontFamily.Monospace,
                    modifier = Modifier.fillMaxWidth(),
                ) }
            }
        }
        if (denial == null && display.bodyTruncated) {
            Text(
                text = stringResource(R.string.chat_tool_body_truncated),
                color = t.text4,
                fontSize = androidx.compose.material3.MaterialTheme.typography.labelMedium.fontSize,
            )
        }
    }
    if (denial != null) {
        Column(Modifier.fillMaxWidth().padding(bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.tool_denied_reason), color = t.text2, fontSize = 13.sp, fontWeight = FontWeight.Medium)
            SelectionContainer { Text(denial.reason, color = t.text3, fontSize = 13.sp, lineHeight = 21.sp) }
            if (display.bodyTruncated) Text(stringResource(R.string.chat_tool_body_truncated), color = t.text4, fontSize = 12.sp)
        }
    }
}

/** Full-width detail surface shared by tool results and Skill documents. */
@Composable
internal fun ToolDetailPanel(
    label: String,
    modifier: Modifier = Modifier,
    footer: @Composable (androidx.compose.foundation.layout.RowScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val t = LingXiTheme.palette
    val shape = RoundedCornerShape(12.dp)
    val maxHeight = (LocalConfiguration.current.screenHeightDp * 0.55f).dp.coerceAtMost(384.dp)
    Column(modifier.fillMaxWidth().padding(top = 6.dp, bottom = 8.dp)
        .clip(shape).background(t.surfaceHover).border(1.dp, t.border, shape)) {
        Text(label, Modifier.padding(start = 14.dp, top = 10.dp, end = 14.dp), color = t.text2, fontSize = 13.sp)
        Column(Modifier.fillMaxWidth().heightIn(max = maxHeight).verticalScroll(rememberScrollState())
            .padding(horizontal = 14.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
        if (footer != null) Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End), verticalAlignment = Alignment.CenterVertically,
            content = footer)
    }
}
