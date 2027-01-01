package com.lingxi.code.conversation

import androidx.compose.material3.MaterialTheme
import com.lingxi.code.safety.ReportButton
import com.lingxi.code.safety.ReportKind

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.text.ClickableText
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.IconButton
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.conflate
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.foundation.layout.width
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.bots.BotProposalCard
import com.lingxi.code.bots.LocalBotProposalReview
import com.lingxi.code.bots.parseBotProposal
import coil3.compose.AsyncImage
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.Pill
import com.lingxi.code.components.UiTags
import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LXFont
import com.lingxi.code.theme.LocalCodeStyle
import com.lingxi.code.theme.LocalMessageStyle
import com.lingxi.code.theme.messageHeadingStyle

/**
 * A single conversation turn — ported from the iOS `MessageBubble`.
 *
 * User turns are right-aligned in a uniformly rounded surface bubble;
 * assistant turns are left-aligned next to the gradient [AssistantAvatar], with
 * an optional "思考了 N 秒" thinking [Pill] above the (bold-markdown) text.
 *
 * @param dimmed fades the most-recent AI reply during voice flow
 *   ("上下文已记入"); wired by the voice overlay in a later phase.
 */
@Composable
fun MessageBubble(
    message: Message,
    modifier: Modifier = Modifier,
    dimmed: Boolean = false,
    bottomSpacing: Dp = 18.dp,
    onShare: (String) -> Unit = com.lingxi.code.share.rememberShare(),
    onOpenLink: (String) -> Unit = {},
    /** Tool-use ids whose result body/diff is expanded — owned by `ChatState`. */
    expandedToolCalls: Set<String> = emptySet(),
    onToggleToolCall: (String) -> Unit = {},
    remoteImageCacheKey: String = "",
    loadRemoteImage: (suspend (String, Boolean) -> ByteArray)? = null,
    agents: List<SessionAgentUi> = emptyList(),
    streaming: Boolean = false,
    finalReply: Boolean = true,
    onBranch: ((String) -> Unit)? = null,
) {
    val t = LingXiTheme.palette
    val lineHeight = LocalMessageStyle.current.lineHeight
    val collapsedHeight = with(LocalDensity.current) { lineHeight.toDp() * 8 }
    if (message.role == Role.User) {
        // A subagent's dispatch prompt arrives as the first USER bubble of its
        // child transcript and runs to thousands of characters. Same policy and
        // the same two strings as the assistant branch below.
        val context = androidx.compose.ui.platform.LocalContext.current
        val peer = remember(message.text, context) { crossSessionMessage(message.text, conversationStrings(context)) }
        val displayText = peer?.text ?: message.text
        val isCollapsible = remember(displayText) {
            AssistantMessageCollapsePolicy.shouldCollapse(displayText, isUser = true)
        }
        var expanded by rememberSaveable(message.id) { mutableStateOf(false) }
        Column(
            modifier = modifier.padding(bottom = bottomSpacing),
            horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            (peer?.label ?: message.originLabel ?: message.tag)?.let { origin ->
                Text(origin, color = t.text3,
                    style = MaterialTheme.typography.labelMedium,
                    textAlign = TextAlign.End,
                    modifier = Modifier.widthIn(max = 700.dp)
                        .testTag("conversation.message.user.origin"))
            }
            if (message.images.isNotEmpty() || message.remoteImages.isNotEmpty()) {
                AttachedImages(message, remoteImageCacheKey, loadRemoteImage)
            }
            message.visualizationContext?.let { VisualizationContextChipView(chip = it) }
            Row(horizontalArrangement = Arrangement.End) {
                Spacer(Modifier.weight(1f))
                if (displayText.isNotBlank()) {
                    Box(
                        modifier = Modifier
                            .widthIn(max = 700.dp)
                            .clip(LXRadius.bubble)
                            .background(t.surfaceHover)
                            .padding(horizontal = 18.dp, vertical = 12.dp),
                    ) {
                        AIText(
                            markdown = displayText,
                            onOpenLink = onOpenLink,
                            modifier = if (isCollapsible && !expanded) {
                                Modifier.heightIn(max = collapsedHeight).clipToBounds()
                            } else Modifier,
                        )
                    }
                }
            }
            if (isCollapsible) {
                val toggleLabel = stringResource(
                    if (expanded) R.string.chat_run_collapse else R.string.chat_run_expand,
                )
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { expanded = !expanded }
                        .testTag("conversation.message.user.toggle")
                        .padding(horizontal = 6.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    LXIcon(
                        name = LXIconName.Chevron,
                        modifier = Modifier.rotate(if (expanded) 180f else 0f),
                        size = 11.dp,
                        color = t.accent,
                        stroke = 2f,
                        contentDescription = null,
                    )
                    Text(
                        text = toggleLabel,
                        color = t.accent,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
            UserMessageActions(message)
        }
    } else {
        val isCollapsible = remember(message.text) {
            AssistantMessageCollapsePolicy.shouldCollapse(message.text)
        }
        var expandedOverride by rememberSaveable(message.id) { mutableStateOf<Boolean?>(null) }
        val expanded = expandedOverride ?: message.streamed
        Row(
            modifier = modifier
                .padding(bottom = bottomSpacing)
                .graphicsLayer { alpha = if (dimmed) 0.4f else 1f },
            horizontalArrangement = Arrangement.spacedBy(11.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {

                // A message the engine supplied structure for renders its blocks
                // IN ORDER — prose as Markdown, tool calls as their derived
                // header + `⎿` result. Everything else (a user turn, a message
                // still streaming) has no blocks and renders its text as before.
                Column(
                    modifier = if (isCollapsible && !expanded) {
                        Modifier.heightIn(max = collapsedHeight).clipToBounds()
                    } else {
                        Modifier
                    },
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (message.blocks.isEmpty()) {
                        PlanAwareText(markdown = message.text, onOpenLink = onOpenLink, streamId = message.id.takeIf { streaming })
                    } else {
                        transcriptBlocks(message.blocks).forEach { block ->
                            when (block) {
                                is TranscriptBlock.Prose -> PlanAwareText(block.text, onOpenLink = onOpenLink, streamId = message.id.takeIf { streaming })
                                is TranscriptBlock.Plan -> PlanDocumentCard(block.markdown, block.writing, onOpenLink)
                                is TranscriptBlock.Tools -> ToolGroupView(block, expandedToolCalls, onToggleToolCall, agents)
                                is TranscriptBlock.Visualization -> VisualizationCard(block.status, block.reference)
                            }
                        }
                    }
                }
                if (isCollapsible) {
                    val toggleLabel = stringResource(
                        if (expanded) R.string.chat_run_collapse else R.string.chat_run_expand,
                    )
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { expandedOverride = !expanded }
                            .testTag("conversation.message.assistant.toggle")
                            .padding(horizontal = 6.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        LXIcon(
                            name = LXIconName.Chevron,
                            modifier = Modifier.rotate(if (expanded) 180f else 0f),
                            size = 11.dp,
                            color = t.accent,
                            stroke = 2f,
                            contentDescription = null,
                        )
                        Text(
                            text = toggleLabel,
                            color = t.accent,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                }
                if (!streaming) {
                    if (message.hasResponseActions()) {
                        if (finalReply) AssistantMessageActions(message, onShare, onBranch)
                    }
                    else ReportButton(ReportKind.AI, message.id)
                }
            }
        }
    }
}

/** Render user media before the prompt, matching the CLI's UserImage → UserText order. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AttachedImages(
    message: Message,
    remoteImageCacheKey: String,
    loadRemoteImage: (suspend (String, Boolean) -> ByteArray)?,
) {
    val images = remember(message.id, message.images, message.remoteImages, remoteImageCacheKey, loadRemoteImage) {
        chatImageThumbnails(message, remoteImageCacheKey, loadRemoteImage).toList()
    }
    ImageThumbnails(images, remoteImageCacheKey)
}

internal class ToolImageHost(val key: String, val load: (suspend (String, Boolean) -> ByteArray)?)
internal val LocalToolImageHost = androidx.compose.runtime.compositionLocalOf { ToolImageHost("", null) }

@Composable
internal fun ToolImageThumbnails(call: ToolCallUi) {
    val host = LocalToolImageHost.current
    val images = remember(call.id, call.images, host.key, host.load) {
        val id = java.util.UUID.randomUUID()
        call.images.mapIndexed { index, image ->
            val data = image.base64
            if (data != null) ChatImageThumbnail("tool:$id:$index", image.mediaType,
                { android.util.Base64.decode(data, android.util.Base64.DEFAULT) }, ImagePreviewSource.Encoded(data, image.mediaType))
            else {
                val ref = requireNotNull(image.reference)
                val loader = host.load
                ChatImageThumbnail("remote:${host.key}:$ref", image.mediaType,
                    if (loader == null) null else suspend { loader(ref, true) },
                    loader?.let { load -> ImagePreviewSource.Remote(ref, image.mediaType) { load(ref, false) } })
            }
        }
    }
    ImageThumbnails(images, host.key + call.id, tool = true)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ImageThumbnails(images: List<ChatImageThumbnail>, remoteImageCacheKey: String, tool: Boolean = false) {
    val t = LingXiTheme.palette
    val context = LocalContext.current
    val sizePx = with(LocalDensity.current) { (if (tool) 134.dp else chatThumbnailSize).roundToPx() }
    var selectedImage by remember(remoteImageCacheKey) { mutableStateOf<ImagePreviewSource?>(null) }
    selectedImage?.let { ImagePreviewDialog(it, onDismiss = { selectedImage = null }) }
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(7.dp),
        verticalArrangement = Arrangement.spacedBy(7.dp),
        modifier = Modifier.widthIn(max = 300.dp),
    ) {
        images.forEachIndexed { index, thumbnail ->
            val request = remember(context, thumbnail, sizePx) { thumbnail.request(context, sizePx) }
            var loading by remember(thumbnail.key, request != null) { mutableStateOf(false) }
            var painted by remember(thumbnail.key, request != null) { mutableStateOf(false) }
            var visibleForProgress by remember(thumbnail.key) { mutableStateOf(false) }
            val label = stringResource(R.string.chat_attached_image_fmt, index + 1)
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(if (tool) 134.dp else chatThumbnailSize, if (tool) 80.dp else chatThumbnailSize)
                    .onVisibilityChanged(minDurationMs = 140, minFractionVisible = 0.01f) { visibleForProgress = it }
                    .clip(RoundedCornerShape(11.dp))
                    .clickable(enabled = thumbnail.preview != null, role = androidx.compose.ui.semantics.Role.Button) {
                        selectedImage = thumbnail.preview
                    }
                    .background(t.surfaceActive)
                    .border(0.5.dp, t.border, RoundedCornerShape(11.dp)),
            ) {
                if (!painted) {
                    if (loading && visibleForProgress && android.animation.ValueAnimator.areAnimatorsEnabled()) {
                        CircularProgressIndicator(Modifier.size(20.dp), color = t.text3, strokeWidth = 1.5.dp)
                    } else {
                        Icon(Icons.Outlined.Image, contentDescription = if (request == null) label else null, tint = t.text3, modifier = Modifier.size(20.dp))
                    }
                }
                if (request != null) AsyncImage(
                    model = request,
                    contentDescription = label,
                    contentScale = if (tool) androidx.compose.ui.layout.ContentScale.Fit else androidx.compose.ui.layout.ContentScale.Crop,
                    modifier = Modifier.matchParentSize(),
                    onLoading = { loading = true; painted = false },
                    onSuccess = { loading = false; painted = true },
                    onError = { loading = false; painted = false },
                )
            }
        }
    }
}

/** Gradient sparkle avatar shown beside every assistant turn. */
@Composable
fun AssistantAvatar(
    modifier: Modifier = Modifier,
    size: Dp = 30.dp,
    corner: Dp = 9.dp,
    glyph: Dp = 15.dp,
) {
    val t = LingXiTheme.palette
    Box(
        modifier = modifier
            .size(size)
            .clip(RoundedCornerShape(corner))
            .background(androidx.compose.material3.MaterialTheme.colorScheme.primaryContainer),
        contentAlignment = Alignment.Center,
    ) {
        LXIcon(name = LXIconName.Sparkle, size = glyph, color = androidx.compose.material3.MaterialTheme.colorScheme.onPrimaryContainer, stroke = 2f)
    }
}

/**
 * Renders an assistant reply as Markdown. Beyond the prototype's `**bold**`, this
 * now renders fenced code blocks, inline code, and bullet / numbered lists — so
 * real coding replies are readable. The PURE parsing lives in `Markdown.kt`
 * ([parseMarkdownBlocks]); this composable only LAYS OUT the resulting blocks.
 */
@Composable
fun AIText(
    markdown: String,
    modifier: Modifier = Modifier,
    onOpenLink: (String) -> Unit = {},
    compact: Boolean = false,
    streamId: String? = null,
    allowBotProposals: Boolean = false,
) {
    val blocks = if (streamId != null) androidx.compose.runtime.key(streamId) {
        val latest by rememberUpdatedState(markdown)
        val rendered by produceState<Pair<String, List<MdBlock>>?>(null, streamId) {
            val parser = StreamingMarkdown()
            snapshotFlow { latest }.conflate().collect { text ->
                val result = withContext(Dispatchers.Default) { parser.update(text) }
                if (latest == text) value = text to result
            }
        }
        rendered?.takeIf { markdown.startsWith(it.first) }?.second.orEmpty()
    } else remember(markdown) { parseMarkdownBlocks(markdown) }
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        blocks.forEach { block ->
            if (allowBotProposals && block is MdBlock.CodeBlock && block.closed && block.language == "lingxi-request") {
                val review = com.lingxi.code.bots.LocalBotSuggestionReview.current
                if (review != null && LocalBotProposalReview.current != null) {
                    val proposal = remember(block.code) { com.lingxi.code.bots.BotSuggestion.parse(block.code) }
                    if (proposal != null) {
                        com.lingxi.code.bots.BotSuggestionCard(proposal, review)
                        return@forEach
                    }
                }
            }
            if (allowBotProposals && block is MdBlock.CodeBlock && block.closed && block.language == "lingxi-bot") {
                val review = LocalBotProposalReview.current
                val proposal = if (review != null) remember(block.code) { parseBotProposal(block.code) } else null
                if (proposal != null && review != null) {
                    BotProposalCard(proposal, review)
                    return@forEach
                }
            }
            MdBlockView(block, onOpenLink, compact)
        }
    }
}

/** Render one [MdBlock]. */
@Composable
private fun MdBlockView(block: MdBlock, onOpenLink: (String) -> Unit, compact: Boolean) {
    val t = LingXiTheme.palette
    // Compact prose in tool output follows the same size and leading as its code.
    val body = if (compact) LocalCodeStyle.current.copy(fontFamily = LXFont.ui) else LocalMessageStyle.current
    when (block) {
        is MdBlock.Paragraph -> {
            val text = inlineSpans(block.spans)
            ClickableText(
                text = text,
                style = body.copy(color = t.text),
                onClick = { offset ->
                    text.getStringAnnotations("url", offset, offset)
                        .firstOrNull()
                        ?.let { onOpenLink(it.item) }
                },
            )
        }

        is MdBlock.Table -> MarkdownTable(block, body, onOpenLink)
        is MdBlock.Heading -> Text(
            inlineSpans(block.spans),
            color = t.text,
            style = if (compact) body.copy(fontWeight = FontWeight.SemiBold) else messageHeadingStyle(body, block.level),
            modifier = Modifier.padding(top = 8.dp, bottom = 3.dp),
        )
        is MdBlock.Quote -> Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.size(width = 3.dp, height = 24.dp).background(t.border))
            Text(inlineSpans(block.spans),
                color = t.text3, style = body)
        }
        is MdBlock.CodeBlock -> CodeBlockView(block)

        is MdBlock.BulletList -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEach { item ->
                ListRow(style = body, marker = "•", spans = item.spans, checked = item.checked, onOpenLink = onOpenLink)
            }
        }

        is MdBlock.NumberedList -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEach { item ->
                ListRow(style = body, marker = item.marker, spans = item.spans, onOpenLink = onOpenLink)
            }
        }
    }
}

/**
 * A single list row: a fixed-width marker gutter + the item's inline content. A task item ([checked] not null) shows a read-only
 * box in the gutter instead of [marker], and the row announces its state.
 */
@Composable
private fun ListRow(
    style: TextStyle,
    marker: String,
    spans: List<MdInline>,
    onOpenLink: (String) -> Unit,
    checked: Boolean? = null,
) {
    val t = LingXiTheme.palette
    val state = checked?.let { stringResource(if (it) R.string.chat_plan_state_completed else R.string.chat_plan_state_pending) }
    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.Top,
        modifier = if (state == null) Modifier else Modifier.semantics(mergeDescendants = true) { stateDescription = state },
    ) {
        if (checked == null) {
            Text(
                text = marker,
                color = t.text3,
                style = style,
                modifier = Modifier.widthIn(min = 18.dp),
            )
        } else {
            Icon(
                imageVector = if (checked) Icons.Outlined.CheckBox else Icons.Outlined.CheckBoxOutlineBlank,
                contentDescription = null,
                tint = t.text3,
                modifier = Modifier.padding(top = 3.dp).size(18.dp),
            )
        }
        val text = inlineSpans(spans)
        ClickableText(
            text = text,
            style = style.copy(color = t.text),
            modifier = Modifier.weight(1f),
            onClick = { offset ->
                text.getStringAnnotations("url", offset, offset)
                    .firstOrNull()
                    ?.let { onOpenLink(it.item) }
            },
        )
    }
}

/** A fenced code block: a monospace surface with a subtle border + optional language label. */
@Composable
private fun CodeBlockView(block: MdBlock.CodeBlock) {
    val clipboard = LocalClipboardManager.current
    val t = LingXiTheme.palette
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(t.surfaceHover)
            .border(0.5.dp, t.border, RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = block.language.ifBlank { "text" },
                modifier = Modifier.weight(1f),
                color = t.text4,
                style = MaterialTheme.typography.labelMedium,
                fontFamily = LXFont.mono,
            )
            Box(Modifier.size(48.dp).clickable { clipboard.setText(AnnotatedString(block.code)) },
                contentAlignment = Alignment.Center) {
                LXIcon(LXIconName.Copy, size = 16.dp, color = t.text3, contentDescription = stringResource(R.string.terminal_copy_button))
            }
        }
        if (block.closed && block.language.equals("mermaid", ignoreCase = true)) {
            MermaidDiagram(block.code)
        } else Text(
            text = block.code,
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            color = t.text2,
            style = LocalCodeStyle.current,
        )
    }
}

/**
 * Build an [androidx.compose.ui.text.AnnotatedString] from [MdInline] spans:
 * `**bold**` → semibold, `` `code` `` → monospace on a tinted background.
 */
@Composable
private fun inlineSpans(spans: List<MdInline>): AnnotatedString {
    val t = LingXiTheme.palette
    val code = LocalCodeStyle.current
    val codeSpan = SpanStyle(
        fontFamily = code.fontFamily, fontSize = code.fontSize,
        background = t.surfaceHover, color = t.text2,
    )
    return inlineSpans(spans, codeSpan, t.accent)
}

private fun inlineSpans(
    spans: List<MdInline>,
    codeSpan: SpanStyle,
    linkColor: Color,
): AnnotatedString =
    buildAnnotatedString {
        spans.forEach { span ->
            when (span) {
                is MdInline.Text -> append(span.text)
                is MdInline.Bold -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                    append(inlineSpans(parseInline(span.text), codeSpan, linkColor))
                }
                is MdInline.Italic -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    append(inlineSpans(parseInline(span.text), codeSpan, linkColor))
                }
                is MdInline.BoldItalic -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, fontStyle = FontStyle.Italic)) {
                    append(inlineSpans(parseInline(span.text), codeSpan, linkColor))
                }
                is MdInline.Strike -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                    append(inlineSpans(parseInline(span.text), codeSpan, linkColor))
                }
                is MdInline.Code -> withStyle(codeSpan) {
                    append(span.text)
                }
                is MdInline.Link -> {
                    pushStringAnnotation(tag = "url", annotation = span.url)
                    withStyle(
                        SpanStyle(
                            color = linkColor,
                            textDecoration = TextDecoration.Underline,
                        ),
                    ) {
                        append(span.label)
                    }
                    pop()
                }
            }
        }
    }

@Composable
private fun MarkdownTable(table: MdBlock.Table, body: TextStyle, onOpenLink: (String) -> Unit) {
    val palette = LingXiTheme.palette
    Column(Modifier.horizontalScroll(rememberScrollState()).border(0.5.dp, palette.border)) {
        (listOf(table.header) + table.rows).forEachIndexed { rowIndex, cells ->
            Row(Modifier.background(if (rowIndex == 0) palette.surfaceHover else Color.Transparent)) {
                cells.forEachIndexed { column, spans ->
                    val text = inlineSpans(spans)
                    ClickableText(text,
                        modifier = Modifier.width(180.dp).border(0.5.dp, palette.border).padding(10.dp),
                        style = body.copy(
                            color = palette.text,
                            fontWeight = if (rowIndex == 0) FontWeight.SemiBold else FontWeight.Normal,
                            textAlign = when (table.alignment[column]) {
                                TableAlignment.Left -> TextAlign.Start
                                TableAlignment.Center -> TextAlign.Center
                                TableAlignment.Right -> TextAlign.End
                            }),
                        onClick = { offset -> text.getStringAnnotations("url", offset, offset)
                            .firstOrNull()?.let { onOpenLink(it.item) } },
                    )
                }
            }
        }
    }
}


@Composable
private fun UserMessageActions(message: Message) {
    val t = LingXiTheme.palette
    val clipboard = LocalClipboardManager.current
    var copyRevision by remember(message.id) { mutableStateOf(0) }
    var copied by remember(message.id) { mutableStateOf(false) }
    androidx.compose.runtime.LaunchedEffect(copyRevision) {
        if (copyRevision > 0) {
            kotlinx.coroutines.delay(1_500)
            copied = false
        }
    }
    val context = androidx.compose.ui.platform.LocalContext.current
    val clock = message.sentAtMs?.let { android.text.format.DateFormat.getTimeFormat(context).format(java.util.Date(it)) }
    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (clock != null) {
            Text(clock, color = t.text3, style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.testTag("conversation.message.user.time"))
        }
        IconButton(
            onClick = {
                clipboard.setText(AnnotatedString(message.text))
                copied = true
                copyRevision++
            },
            // Keep the metadata row compact; Compose expands the touch target.
            modifier = Modifier.size(28.dp).testTag("conversation.message.user.copy"),
        ) {
            LXIcon(if (copied) LXIconName.Check else LXIconName.Copy,
                size = 13.dp, color = t.text3,
                contentDescription = stringResource(if (copied) R.string.chat_message_copied else R.string.chat_message_copy))
        }
    }
}
