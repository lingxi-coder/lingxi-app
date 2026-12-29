package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientCommand

/** Recheck continuations even when the initial prompt was admitted earlier.
 * Cancellation, denial, read-only inspection and task stops remain available. */
internal fun requiresAiSharing(command: ClientCommand) = when (command) {
    is ClientCommand.SendPrompt, is ClientCommand.SendAudioPrompt, is ClientCommand.RunSlashCommand,
    is ClientCommand.AnswerAskUserQuestion, is ClientCommand.ApprovePermission,
    is ClientCommand.ResumeWorkflow, is ClientCommand.ResumeTurn, ClientCommand.ForceCompact -> true
    else -> false
}
