import { INITIAL_HISTORY_ROWS } from '../../shared/sessionHistory';
import type { NarrationRunItem, RunItem } from '../model/runItem';
import type { AskUserQuestionRequestDto, ClientEvent, PermissionRequest, ImageRefDto } from '@lingxi/bridge-client';
import type { ImageAttachment } from './imageInput';
import { promptWithFileMentions } from '../../shared/fileMentions';
import { appendPendingUserPrompt, appendUserPrompt, conversationFromMessages, emptyConversation, reduceEvent, type ConversationState } from './conversation';
import { emptyDesktopState, reduceDesktopEvent, type DesktopState } from './desktopState';

interface WaitingPrompt extends NarrationRunItem {
  attachments: ImageAttachment[];
  clearedRevision: number;
}

export interface SideChatState {
  id: string;
  hostId: string;
  conversation: ConversationState;
  desktop: DesktopState;
  queued: WaitingPrompt[];
  awaitingStart?: boolean;
  historyStart?: number;
  compactCount?: number;
  draft: string;
  images: ImageAttachment[];
  draftRevision: number;
  permissions: PermissionRequest[];
  questions: AskUserQuestionRequestDto[];
  restoring?: boolean;
  restoreFailed?: boolean;
  closing: boolean;
  ending: boolean;
  error?: string;
}
export function newSideChat(id: string, hostId: string): SideChatState {
  return { id, hostId, conversation: { ...emptyConversation(), sessionKey: `side:${id}` }, desktop: emptyDesktopState(), queued: [], draft: '', images: [], draftRevision: 0, permissions: [], questions: [], closing: false, ending: false };
}
// Keep waiting rows outside the live stream so deltas and turn_started
// cannot append to them or mark later messages as delivered.
export function queueSidePrompt(side: SideChatState, sentAt: number): SideChatState {
  const text = side.draft.trim();
  if (!text || text.startsWith('/') || side.closing || side.restoring) return side;
  if (side.images.length && (side.conversation.running || side.queued.length)) return side;
  const prompt = appendPendingUserPrompt(emptyConversation(), text, side.images, sentAt).items[0];
  if (prompt?.type !== 'narration') return side;
  const row: WaitingPrompt = { ...prompt, id: `waiting-${side.draftRevision}`,
    attachments: side.images, clearedRevision: side.draftRevision + 1 };
  return { ...side, draft: '', images: [], draftRevision: row.clearedRevision, queued: [...side.queued, row], error: undefined };
}

export function editQueuedPrompt(side: SideChatState, row: WaitingPrompt): SideChatState {
  // A contenteditable placeholder <br> serializes to one newline after Backspace.
  if (side.closing || side.restoring || (side.draft && side.draft !== '\n')
    || side.images.length || side.queued.at(-1) !== row) return side;
  return { ...side, queued: side.queued.slice(0, -1), draft: row.text,
    images: row.attachments, draftRevision: side.draftRevision + 1 };
}

// A failed dispatch must never replace text entered after local acceptance.
export function rejectQueuedPrompt(side: SideChatState, row: WaitingPrompt): SideChatState {
  if (side.queued[0] !== row) return side;
  if (side.queued.length > 1) return restoreQueuedDrafts(side);
  const queued = side.queued.slice(1);
  if (side.draftRevision === row.clearedRevision) {
    return { ...side, queued, draft: row.text, images: row.attachments, draftRevision: side.draftRevision + 1 };
  }
  const conversation = appendUserPrompt(side.conversation, row.text, row.attachments, row.sentAt, undefined, 'failed');
  return { ...side, queued, conversation };
}

export function restoreQueuedDrafts(side: SideChatState): SideChatState {
  if (!side.queued.length) return side;
  const draft = [...side.queued.map(row => row.text), side.draft].filter(Boolean).join('\n\n');
  return { ...side, queued: [], draft, images: [...side.queued.flatMap(row => row.attachments), ...side.images], draftRevision: side.draftRevision + 1 };
}

export function admitQueuedPrompt(side: SideChatState, row: WaitingPrompt): SideChatState {
  if (side.queued[0] !== row) return side;
  const conversation = appendUserPrompt(side.conversation, row.text, row.attachments, row.sentAt);
  return { ...side, queued: side.queued.slice(1), awaitingStart: true, error: undefined, conversation: { ...conversation, running: true } };
}

function cancelActiveCompact(conversation: ConversationState): ConversationState {
  return conversation.activeCompactionId === null ? conversation
    : reduceEvent(conversation, { type: 'compaction_status', phase: 'cancelled' });
}

// Side Chat snapshots carry events, not persisted main-chat message cursors.
// Page at user boundaries so an answer and its tool activity stay together.
export function sidePageStart(items: readonly RunItem[], end = items.length): number {
  for (let i = end - INITIAL_HISTORY_ROWS; i > 0; i--) {
    const row = items[i];
    if (row?.type === 'narration' && row.role === 'user') return i;
  }
  return 0;
}

// Keep sealed turns outside the streaming reducer. Events that can address
// older rows (retractions, delayed tools, compaction, etc.) get the full log.
export function replaySideEvents(id: string, hostId: string, events: ClientEvent[]): SideChatState {
  let side = newSideChat(id, hostId);
  let sealed: RunItem[] = [];
  let tools: Record<string, number> = Object.create(null);
  function joinHistory() {
    if (!sealed.length) return;
    const c = side.conversation;
    const offset = sealed.length;
    for (const [key, index] of Object.entries(c.toolIndex)) tools[key] = offset + index;
    side.conversation = { ...c, items: sealed.concat(c.items), toolIndex: { ...tools },
      openAssistantIndex: c.openAssistantIndex < 0 ? -1 : offset + c.openAssistantIndex,
      openThinkingIndex: c.openThinkingIndex < 0 ? -1 : offset + c.openThinkingIndex };
    sealed = [];
    tools = Object.create(null);
  }
  for (let i = 0; i < events.length; i++) {
    let event = events[i]!;
    if (typeof event?.type !== 'string') throw new Error('Invalid Side Chat event');
    switch (event.type) {
      case 'text_delta': {
        let text = event.text;
        while (events[i + 1]?.type === 'text_delta') {
          const delta = events[++i] as typeof event;
          text += delta.text;
        }
        if (text !== event.text) event = { ...event, text };
        break;
      }
      case 'tool_use_result':
      case 'tool_heartbeat':
        if (Object.prototype.hasOwnProperty.call(tools, event.id)) joinHistory();
        break;
      case 'tool_use_started':
      case 'thinking_delta':
      case 'message_complete':
      case 'turn_started':
      case 'turn_ended':
      case 'assistant_block_start':
      case 'usage_update':
      case 'message_identity':
      case 'query_model_change':
      case 'system_notice':
        break;
      default:
        joinHistory();
    }
    side = reduceSideChat(side, event);
    const c = side.conversation;
    if (event.type !== 'turn_ended' || c.activeCompactionId !== null || !c.items.length) continue;
    if (c.items.some(row => (row.type === 'page' || row.type === 'visualization') && row.status === 'pending')) continue;
    for (const [key, index] of Object.entries(c.toolIndex)) tools[key] = sealed.length + index;
    for (const item of c.items) sealed.push(item);
    side.conversation = { ...c, items: [], toolIndex: {} };
  }
  joinHistory();
  return side;
}

export function replaySideChat(id: string, hostId: string, events: ClientEvent[], previous?: SideChatState): SideChatState {
  return reconcileSideChat(replaySideEvents(id, hostId, events), previous);
}

export function reconcileSideChat(restored: SideChatState, previous?: SideChatState): SideChatState {
  const side = { ...restored };
  const { id, hostId, conversation: c } = side;
  const same = previous?.hostId === hostId && previous.id === id;
  const start = sidePageStart(c.items);
  side.historyStart = same ? Math.min(previous.historyStart ?? start, start) : start;
  // Local item IDs may change after optimistic prompt reconciliation.
  if (!same || !c.activeCompactionId || !previous.conversation.activeCompactionId ||
      side.compactCount !== previous.compactCount) return side;
  const active = previous.conversation.items.find(item => item.id === previous.conversation.activeCompactionId);
  if (active?.type !== 'compaction' || active.status !== 'running') return side;
  const index = c.items.findIndex(item => item.id === c.activeCompactionId);
  const row = c.items[index];
  if (row?.type !== 'compaction') return side;
  const items = c.items.slice();
  items[index] = { ...row, startedAt: active.startedAt,
    phaseStartedAt: row.phase === active.phase ? active.phaseStartedAt : row.phaseStartedAt };
  side.conversation = { ...c, items };
  return side;
}

export function reduceSideChat(side: SideChatState, event: ClientEvent): SideChatState {
  // Parent history must never become visible in the side transcript.
  if (event.type === 'session_resumed') return side;
  if (event.type === 'side_chat_permission') {
    if (event.side_id !== side.id) return side;
    return { ...side, permissions: [...side.permissions.filter((request) => request.request_id !== event.request.request_id), event.request] };
  }
  // The manager records only new side user messages for RAM snapshot replay.
  if (event.type === 'message_complete' && event.message?.role === 'user') {
    const restored = conversationFromMessages([event.message]);
    let nextId = side.conversation.nextId;
    const items = restored.items.map((item) => ({ ...item, id: `i${nextId++}` }));
    return { ...side, conversation: { ...side.conversation, items: [...side.conversation.items, ...items], nextId } };
  }
  const permission = event as unknown as { type: string; request?: PermissionRequest; payload?: PermissionRequest };
  const next = { ...side, conversation: reduceEvent(side.conversation, event), desktop: reduceDesktopEvent(side.desktop, event) };
  if (event.type === 'compaction_status' && !side.conversation.activeCompactionId && next.conversation.activeCompactionId) {
    next.compactCount = (side.compactCount ?? 0) + 1;
  }
  if (permission.type === 'permission_request') {
    const request = permission.request ?? permission.payload;
    if (request) next.permissions = [...side.permissions.filter((entry) => entry.request_id !== request.request_id), request];
  }
  if (event.type === 'permission_request_resolved') next.permissions = side.permissions.filter((entry) => entry.request_id !== event.request_id);
  if (event.type === 'ask_user_question') next.questions = [...side.questions.filter((entry) => entry.request_id !== event.request.request_id), event.request];
  if (event.type === 'ask_user_question_resolved') next.questions = side.questions.filter((entry) => entry.request_id !== event.request_id);
  if (event.type === 'turn_started' || event.type === 'turn_ended') next.awaitingStart = false;
  if (event.type === 'error' && side.awaitingStart) {
    next.awaitingStart = false;
    next.conversation = { ...next.conversation, running: false };
    return restoreQueuedDrafts(next);
  }
  if (event.type === 'turn_ended' && event.outcome.type === 'cancelled') {
    // Recovery emits a cancelled turn even when the engine exited before
    // publishing a terminal compaction_status.
    next.conversation = cancelActiveCompact(next.conversation);
    return restoreQueuedDrafts(next);
  }
  return next;
}
export function acknowledgeSidePrompt(side: SideChatState, text: string, images: readonly ImageRefDto[] = []): SideChatState {
  const prompt = sidePlanPrompt(text) ?? (/^\s*\//.test(text) ? '' : text);
  return { ...side, draft: side.draft === text ? '' : side.draft, error: undefined,
    conversation: prompt ? appendUserPrompt(side.conversation, prompt, images) : side.conversation };
}

export function sidePlanPrompt(text: string): string | undefined {
  const match = /^\s*\/plan(?:\s+([\s\S]*))?$/.exec(text);
  return match ? (match[1] ?? '').trim() : undefined;
}

export function sideCommandInput(text: string, images: readonly ImageRefDto[] = []) {
  return /^\s*\//.test(text)
    ? { type: 'run_slash_command', raw: text.trim(), images: [...images] }
    : { type: 'send_prompt', text, images: [...images] };
}
export function sideCreationInput(text: string, files: string[] = []): string | undefined | null {
  const match = /^\s*\/side(?:\s+([\s\S]*))?\s*$/.exec(text);
  return match ? promptWithFileMentions(match[1]?.trim() ?? '', files) || undefined : null;
}

/** Preserve drafts and visible history while releasing dead process interactions. */
export function disconnectSideChat(side: SideChatState): SideChatState {
  return { ...restoreQueuedDrafts(side), restoring: true, ending: false, permissions: [], questions: [],
    conversation: { ...cancelActiveCompact(side.conversation), running: false } };
}
