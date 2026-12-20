import type { NarrationRunItem } from '../model/runItem';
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
  draft: string;
  images: ImageAttachment[];
  draftRevision: number;
  permissions: PermissionRequest[];
  questions: AskUserQuestionRequestDto[];
  restoring?: boolean;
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

// Snapshots replay the full ordered event log without timestamps. Match by
// compact ordinal because optimistic prompt rows can change local item IDs.
export function replaySideChat(id: string, hostId: string, events: ClientEvent[], previous?: SideChatState): SideChatState {
  const side = events.reduce(reduceSideChat, newSideChat(id, hostId));
  const conversation = side.conversation;
  if (conversation.activeCompactionId === null || !previous || previous.hostId !== hostId
    || previous.id !== id || previous.conversation.activeCompactionId === null) return side;
  const before = previous.conversation.items.filter(item => item.type === 'compaction');
  const after = conversation.items.filter(item => item.type === 'compaction');
  const active = before[before.length - 1];
  if (before.length !== after.length || active?.status !== 'running') return side;
  const items = conversation.items.map(item => {
    if (item.type !== 'compaction' || item.id !== conversation.activeCompactionId) return item;
    return { ...item, startedAt: active.startedAt,
      phaseStartedAt: item.phase === active.phase ? active.phaseStartedAt : item.phaseStartedAt };
  });
  return { ...side, conversation: { ...conversation, items } };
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
