package com.lingxi.code.conversation

import androidx.compose.runtime.Immutable

/**
 * One row of the conversation transcript, in render order. The LazyColumn in
 * `ChatScreen` iterates exactly ONE list of these — built by
 * [buildChatRenderItems] — instead of stitching together separate `items()`
 * blocks, so ordering lives in one testable place. Message, shell, empty, and
 * streaming rows keep stable keys for scroll anchoring and animations. Running
 * agents and questions intentionally live outside this transcript
 * list; terminal Agent results are durable rows anchored after their message.
 */
sealed interface ChatRenderItem {
    /** LazyColumn item key — stable across recompositions. */
    val key: String

    /** LazyColumn contentType, for slot reuse across items of the same shape. */
    val contentType: String

    /** The empty-chat hero shown before any message exists. */
    data object Empty : ChatRenderItem {
        override val key: String get() = "empty"
        override val contentType: String get() = "empty"
    }

    /** A settled transcript message (user or assistant). */
    @Immutable
    data class Message(val message: com.lingxi.code.model.Message) : ChatRenderItem {
        override val key: String get() = message.id
        override val contentType: String get() = "message"
    }

    @Immutable
    data class SkillInstructions(val message: com.lingxi.code.model.Message, val name: String) : ChatRenderItem {
        override val key get() = message.id
        override val contentType get() = "skill_instructions"
    }

    /**
     * The assistant message currently receiving deltas. Same contentType as
     * [Message] — it becomes one when the turn settles, keeping its id/key.
     */
    @Immutable
    data class Streaming(val message: com.lingxi.code.model.Message) : ChatRenderItem {
        override val key: String get() = message.id
        override val contentType: String get() = "message"
    }

    /**
     * An inline visualization slot. Keyed by its message and ordinal so the
     * same WebView survives the streaming row settling into a message.
     */
    @Immutable
    data class Visualization(
        val messageId: String,
        val ordinal: Int,
        val status: VisualizationSlotStatus,
        val reference: VisualizationRef?,
    ) : ChatRenderItem {
        override val key: String get() = "$messageId:visualization:$ordinal"
        override val contentType: String get() = "visualization"
    }

    /** Consecutive tools can span provider message envelopes within a turn. */
    @Immutable
    data class Tools(val calls: List<ToolCallUi>, val anchor: String = calls.first().id) : ChatRenderItem {
        override val key get() = "tool-group:$anchor"
        override val contentType get() = "tool_group"
    }

    /** A terminal Agent result anchored after the assistant message it produced. */
    @Immutable
    data class AgentRun(val run: AgentRunState) : ChatRenderItem {
        override val key: String get() = "agent-run-${run.turnId}"
        override val contentType: String get() = "agent_run"
    }

    /** A live/completed shell invocation's expandable terminal card. */
    @Immutable
    data class Shell(val shell: ShellToolCardState) : ChatRenderItem {
        override val key: String get() = "shell-${shell.taskId}"
        override val contentType: String get() = "shell"
    }

    /** Fallback typing indicator when a source streams without a run trace. */
    data object StreamingIndicator : ChatRenderItem {
        override val key: String get() = "streaming"
        override val contentType: String get() = "streaming"
    }
}

/**
 * Build the transcript rows in today's exact visual order: empty hero (new
 * chat only), settled messages oldest-first, the streaming message, shell
 * cards and the no-trace streaming indicator. The active agent is pinned above
 * the composer beside Tasks/Todos; terminal agents follow their associated
 * assistant message. `AskUserQuestion` uses a modal sheet. Pure — unit-tested
 * on the JVM.
 */
fun buildChatRenderItems(state: ChatState, anchoredMessageUuid: String? = null): List<ChatRenderItem> =
    buildChatHistory(state, anchoredMessageUuid).withTail(state)

/** The live trace affects historical tools and captures, but its reasoning text and revision do not. */
internal data class ChatHistoryKey(
    val session: String,
    val messages: List<com.lingxi.code.model.Message>,
    val runs: Map<String, AgentRunState>,
    val turn: Long?,
    val active: Boolean,
    val workers: Boolean,
    val tools: List<AgentToolRunState>,
    val anchor: String?,
    val emptyHero: Boolean,
)

internal fun ChatState.historyKey(anchor: String?) = ChatHistoryKey(
    session.id, messages, agentRunsByMessageId, agentRun?.turnId, agentRun?.active == true,
    (agentRun?.activeWorkers ?: 0) > 0, agentRun?.tools.orEmpty(), anchor, isNew && messages.isEmpty() && !streaming,
)

internal class ChatHistory(val rows: List<ChatRenderItem>, val hidden: Set<String>)

internal fun buildChatHistory(state: ChatState, anchoredMessageUuid: String?): ChatHistory {
    val hidden = state.messages.flatMapTo(mutableSetOf()) { it.loopFoldedItemIds }
    val rows = buildSettledRows(state, anchoredMessageUuid, hidden)
    return ChatHistory(if (hidden.isEmpty()) rows else rows.filterNot { it.key in hidden }, hidden)
}

private fun buildSettledRows(
    state: ChatState, anchoredMessageUuid: String?, hidden: MutableSet<String>,
): List<ChatRenderItem> = buildList {
    val pinnedTurnId = agentRunForBottomPanel(state)?.turnId
    if (state.isNew && state.messages.isEmpty() && !state.streaming) {
        add(ChatRenderItem.Empty)
    }
    // A persisted ToolUse is not proof of current execution. Live/recovery
    // trace events are authoritative; incomplete historical records stay neutral.
    val authoritativeTools = buildMap<String, ToolCallUi> {
        val runs = state.agentRunsByMessageId.values + listOfNotNull(state.agentRun)
        runs.forEach { run ->
            run.tools.forEach { tool ->
                if (tool.status != AgentToolStatus.Running || run.active || run.activeWorkers > 0) {
                    put(tool.id, tool.toToolCall())
                }
            }
        }
    }
    var canMergeTools = true
    fun appendTools(calls: List<ToolCallUi>, anchor: String) {
        val previous = if (canMergeTools) lastOrNull() as? ChatRenderItem.Tools else null
        if (previous == null || !sameToolGroup(previous.calls.last(), calls.first())) add(ChatRenderItem.Tools(calls, anchor))
        else { removeAt(lastIndex); add(previous.copy(calls = previous.calls + calls)) }
        canMergeTools = true
    }
    state.messages.forEachIndexed { messageIndex, message ->
        val isLinkAnchor = anchoredMessageUuid?.let(message::matchesTranscriptUuid) == true
        if (isLinkAnchor) hidden.remove(message.id)
        if (message.id in hidden) return@forEachIndexed
        if (isLinkAnchor) canMergeTools = false
        if (message.loopWakeupStreak != null) canMergeTools = false
        if (message.role == com.lingxi.code.model.Role.Ai && message.blocks.isNotEmpty()) {
            val projectedBlocks = message.blocks.map { block ->
                if (block !is MessageContent.Tool) block else {
                    val call = block.call
                    val live = authoritativeTools[call.id]
                    MessageContent.Tool(when {
                        live != null -> call.copy(status = live.status, header = live.header ?: call.header,
                            images = live.images.ifEmpty { call.images },
                            display = live.display ?: call.display, questionAnswers = live.questionAnswers ?: call.questionAnswers,
                            localApp = live.localApp ?: call.localApp, skillBody = live.skillBody ?: call.skillBody,
                            spawnedAgentId = live.spawnedAgentId ?: call.spawnedAgentId)
                        call.status == AgentToolStatus.Running -> call.copy(status = AgentToolStatus.Unknown)
                        else -> call
                    })
                }
            }
            transcriptBlocks(projectedBlocks).forEachIndexed { index, block ->
                when (block) {
                    is TranscriptBlock.Plan -> {
                        canMergeTools = false
                        add(ChatRenderItem.Message(message.copy(id = "plan:${block.id}", text = block.markdown,
                            blocks = listOf(MessageContent.Tool(ToolCallUi(id = "plan:${block.id}", tool = "ExitPlanMode",
                                planMarkdown = block.markdown, status = if (block.writing) AgentToolStatus.Running else AgentToolStatus.Unknown))))))
                    }
                    // Tool IDs can recur in restored provider envelopes. The source
                    // message and block identify this row independently of that ID.
                    is TranscriptBlock.Tools -> appendTools(block.calls, "${message.id}:$index:${block.firstToolId}")
                    is TranscriptBlock.Prose -> add(ChatRenderItem.Message(message.copy(
                        id = if (index == 0) message.id else "${message.id}:prose:$index",
                        text = block.text, blocks = listOf(MessageContent.Text(block.text)),
                    )))
                    is TranscriptBlock.Visualization -> {
                        canMergeTools = false
                        add(ChatRenderItem.Visualization(message.id, block.ordinal, block.status, block.reference))
                    }
                }
            }
        } else if (message.text.isNotBlank() || message.images.isNotEmpty() || message.blocks.isNotEmpty()) {
            val previousTool = (lastOrNull() as? ChatRenderItem.Tools)?.calls?.lastOrNull()
            val skillName = message.skillName?.takeIf { it.isNotBlank() }
                ?: previousTool?.takeIf { matchesSkillInstructions(it, message.text) }?.let { it.header?.primary ?: it.tool }
            if (message.role == com.lingxi.code.model.Role.User && message.images.isEmpty() && skillName != null) {
                add(ChatRenderItem.SkillInstructions(message, skillName))
            } else add(ChatRenderItem.Message(message))
        }
        val run = state.agentRunsByMessageId[message.id]
        // Resumed JSONL has no turn IDs; Finished traces are reconstructed per
        // envelope. Only the final assistant envelope owns that synthetic footer.
        val syntheticInterior = run?.outcome == AgentRunOutcome.Finished &&
            state.messages.getOrNull(messageIndex + 1)?.role == com.lingxi.code.model.Role.Ai
        if (!syntheticInterior) {
            run?.takeUnless { it.turnId == pinnedTurnId }?.let { add(ChatRenderItem.AgentRun(it)) }
        }
        if (isLinkAnchor || message.role == com.lingxi.code.model.Role.User || (run != null && !syntheticInterior)) {
            canMergeTools = false
        }
    }
    // The active run is pinned outside the transcript until settlement.
    // Keep its captures visible without duplicating a replayed tool row.
    state.agentRun?.takeIf { it.active }?.tools?.filter { it.images.isNotEmpty() }?.let { captures ->
        if (captures.isNotEmpty()) {
            val shown = filterIsInstance<ChatRenderItem.Tools>().flatMap { it.calls }.mapTo(mutableSetOf()) { it.id }
            for (capture in captures) if (shown.add(capture.id)) {
                appendTools(listOf(capture.toToolCall()), "capture:${capture.id}")
            }
        }
    }
}

// A concatenated view avoids copying the transcript on each delta. Compose also compares
// updated lists for equality, so skip an identical prefix in that comparison.
private class ChatRows(
    private val history: List<ChatRenderItem>,
    private val tail: List<ChatRenderItem>,
) : AbstractList<ChatRenderItem>(), RandomAccess {
    override val size get() = history.size + tail.size
    override fun get(index: Int) = if (index < history.size) history[index] else tail[index - history.size]
    override fun equals(other: Any?): Boolean =
        if (other is ChatRows && history === other.history) tail == other.tail else super.equals(other)
    override fun hashCode(): Int = super.hashCode()
}

internal fun ChatHistory.withTail(state: ChatState): List<ChatRenderItem> = buildList<ChatRenderItem> {
    state.streamingMessage?.copy(streamed = true)?.let { live ->
        // A visualization splits the live message into the same rows (and
        // keys) it will have once settled, so its WebView is not remounted.
        if (live.blocks.none { it is MessageContent.Visualization }) {
            add(ChatRenderItem.Streaming(live))
        } else {
            transcriptBlocks(live.blocks).forEachIndexed { index, block ->
                when (block) {
                    is TranscriptBlock.Visualization ->
                        add(ChatRenderItem.Visualization(live.id, block.ordinal, block.status, block.reference))
                    is TranscriptBlock.Prose -> add(ChatRenderItem.Streaming(live.copy(
                        id = if (index == 0) live.id else "${live.id}:prose:$index",
                        text = block.text, blocks = listOf(MessageContent.Text(block.text)),
                    )))
                    is TranscriptBlock.Plan, is TranscriptBlock.Tools -> Unit
                }
            }
        }
    }
    state.shellTools.forEach { add(ChatRenderItem.Shell(it)) }
    if (state.streaming && state.agentRun == null) {
        add(ChatRenderItem.StreamingIndicator)
    }
}.let { tail ->
    ChatRows(rows, if (hidden.isEmpty()) tail else tail.filterNot { it.key in hidden })
}

/** Live agent work belongs beside Tasks/Todos even if its parent turn ended. */
internal fun agentRunForBottomPanel(state: ChatState): AgentRunState? {
    state.agentRun?.takeIf { it.active || it.activeWorkers > 0 }?.let { return it }
    return state.agentRunsByMessageId.values
        .filter { it.activeWorkers > 0 }
        .maxByOrNull { it.turnId }
}

/** The one blocking question presented by the native sheet; later requests queue. */
internal fun pendingQuestionForSheet(state: ChatState) = state.pendingQuestions.firstOrNull()

/** Match iOS's compact row boundaries independently of activity and streamed text. */
internal fun transcriptSpacingBefore(previous: ChatRenderItem?, current: ChatRenderItem): Int {
    if (previous == null || previous == ChatRenderItem.Empty || current == ChatRenderItem.Empty) return 0
    fun ChatRenderItem.isUser(): Boolean = when (this) {
        is ChatRenderItem.Message -> message.role == com.lingxi.code.model.Role.User
        is ChatRenderItem.Streaming -> message.role == com.lingxi.code.model.Role.User
        else -> false
    }
    fun ChatRenderItem.isActivity(): Boolean = this is ChatRenderItem.Tools ||
        this is ChatRenderItem.AgentRun || this is ChatRenderItem.SkillInstructions || this == ChatRenderItem.StreamingIndicator
    if (previous.isUser() || current.isUser()) return 16
    if (previous.isActivity() || current.isActivity()) return 8
    return 12
}
