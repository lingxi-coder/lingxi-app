import { executionCommand, type ExecutionScope, type MemberExecutionCommand } from './execution.js';

type Submit = Extract<MemberExecutionCommand, { action: 'submit' }>;

/** The only durable input is the user's confirmed task description. Use the
 * same IDs across devices and retries, assigned when the user confirmed.
 * The caller must supply a verified conversation scope and an audience
 * authorized for the whole message. No transcript or room metadata here. */
export interface ConfirmedCallTask extends ExecutionScope {
  conversationId: string;
  channelGeneration?: number;
  sharedBotId: string;
  assignmentId: string;
  voiceTurn?: true;
  text: string;
}

/** The ordinary Teams submit path rechecks membership, targets and quota.
 * Playback, hang-up and transport callbacks have no handle on this task. */
export function callTaskSubmission<T>(task: ConfirmedCallTask, send: (command: Submit) => Promise<T>) {
  const { teamId, generation, conversationId, channelGeneration, sharedBotId, assignmentId } = task;
  const command = executionCommand({ teamId, generation }, 'submit', {
    conversationId, messageId: assignmentId, changeId: assignmentId, targets: [sharedBotId],
    text: task.text.trim(), ...(task.voiceTurn ? { voiceTurn: true as const } : {}), ...(channelGeneration === undefined ? {} : { channelGeneration, channelMode: 'chat' }),
  }, assignmentId);
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= Promise.resolve().then(() => send(structuredClone(command))).catch(error => {
      pending = undefined; // Lost receipts retry the original command, never a new task.
      throw error;
    });
    return pending;
  };
}
