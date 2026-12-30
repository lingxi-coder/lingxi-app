import type { ClientEvent, MessageDto, SessionAgentSummaryDto } from '@lingxi/bridge-client';
import type { RemotePromptOrigin, RemoteRecord, RemoteSeqRecord } from '@lingxi/bridge-client/remote';
import {
  anchorTranscriptAgents,
  type AgentAnchors,
  appendUserPrompt,
  conversationFromMessages,
  emptyConversation,
  prependHistory,
  isSupportedImageMediaType,
  reduceEvent,
  type ConversationState,
  type RunItem,
} from './reuse';
import { displayText } from './text';

/**
 * Prefix of an image URL that is really a reference the desktop keeps: the
 * viewer fetches the bytes with `image.get` when the user asks for them. Image
 * URLs that do not start with `data:` are treated the same way, since only the
 * desktop knows what they mean.
 */
export const IMAGE_REF_SCHEME = 'lingxi-remote-image:';

/** The reference an image URL stands for, or `undefined` for a `data:` URL that can be shown as it is. */
export function imageRefOf(url: string): string | undefined {
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,/iu.test(url)) return undefined;
  return url.startsWith(IMAGE_REF_SCHEME) ? url.slice(IMAGE_REF_SCHEME.length) : url;
}

/** Where a prompt came from, for the label under a user message. */
export interface PromptMeta {
  origin: RemotePromptOrigin;
  deviceName?: string;
  /** The Bot that handed the prompt over, when `origin` is `bot`. */
  fromBotName?: string;
  turnId: number;
}

/** A transcript row the engine's event stream has no item for. */
export interface ExtraRow {
  id: string;
  kind: 'omitted' | 'computer_access';
  /** The item after which it belongs; `null` for the start of the transcript. */
  afterItemId: string | null;
  /** The apps named in a computer-access request, or the event type of an omitted event. */
  detail?: string;
}

/** Everything the transcript view needs; replaced (never mutated) on every change. */
export interface Transcript {
  /** Stable while only the text of this one narration/reasoning block changes. */
  stream?: { readonly index: number };
  conversation: ConversationState;
  agents?: readonly SessionAgentSummaryDto[];
  agentAnchors?: AgentAnchors;
  promptMeta: ReadonlyMap<string, PromptMeta>;
  extras: readonly ExtraRow[];
  /** Tool calls whose result the desktop cut down before sending. */
  truncatedTools: ReadonlySet<string>;
}

export function emptyTranscript(): Transcript {
  return { conversation: emptyConversation(), promptMeta: new Map(), extras: [], truncatedTools: new Set() };
}

/**
 * Builds a transcript from a session's base conversation and the records after
 * it, and extends it one record at a time. The reducer and the message
 * conversion are the Electron renderer's, so a session reads the same here as
 * on the desktop; this class adds only what the remote stream has on top: the
 * prompt records (the engine's event stream does not contain the user's
 * prompts), image references, and rows for events too large to send.
 */
export class TranscriptBuilder {
  private conversation: ConversationState;
  private agents: SessionAgentSummaryDto[] = [];
  private agentAnchors: AgentAnchors = new Map();
  private promptMeta = new Map<string, PromptMeta>();
  private extras: ExtraRow[] = [];
  private truncatedTools = new Set<string>();
  private nextExtra = 1;
  private stream?: Transcript['stream'];
  private placementDirty = true;

  constructor(baseMessages: readonly MessageDto[] = []) {
    this.conversation = baseMessages.length > 0 ? conversationFromMessages(baseMessages) : emptyConversation();
  }

  /** A builder for `messages` with `records` applied in order. */
  static from(messages: readonly MessageDto[], records: readonly RemoteSeqRecord[]): TranscriptBuilder {
    const builder = new TranscriptBuilder(messages);
    for (const { record } of records) builder.apply(record);
    // Replayed deltas have no wire timestamp. The local replay time is not
    // the reply time. Keep the stored message clocks and future live arrivals.
    if (records.length) {
      const { conversation } = builder;
      builder.conversation = { ...conversation, items: conversation.items.map(item =>
        item.type === 'narration' && item.streamed ? { ...item, sentAt: undefined } : item) };
    }
    return builder;
  }

  apply(record: RemoteRecord): void {
    switch (record.type) {
      case 'event':
        this.applyEvent(record.event, record.truncated === true);
        break;
      case 'prompt':
        this.applyPrompt(record);
        break;
      case 'computer_access_request':
        this.addExtra('computer_access', displayText(record.request.apps.map((app) => app.label).join(', '), 120));
        break;
      case 'omitted':
        this.addExtra('omitted', displayText(record.event_type ?? '', 60));
        break;
      case 'permission_request':
        // What can be answered is the session's pending set; the request is not a transcript row.
        break;
    }
  }

  /** The turn state reported by the desktop wins over what the events imply. */
  setRunning(running: boolean): void {
    if (this.conversation.running !== running) this.conversation = { ...this.conversation, running };
  }

  prepend(messages: readonly MessageDto[], firstIndex: number): void {
    this.conversation = prependHistory(this.conversation, messages, String(firstIndex));
    this.stream = undefined;
    this.placementDirty = true;
  }

  snapshot(): Transcript {
    if (this.placementDirty) {
      this.agentAnchors = anchorTranscriptAgents(this.agentAnchors, this.conversation.items, this.agents);
      this.placementDirty = false;
    }
    return {
      conversation: this.conversation,
      ...(this.stream && { stream: this.stream }),
      agents: this.agents,
      agentAnchors: this.agentAnchors,
      promptMeta: this.promptMeta,
      extras: this.extras,
      truncatedTools: this.truncatedTools,
    };
  }

  private applyEvent(event: ClientEvent, truncated: boolean): void {
    // Snapshot bases already own the transcript. Lifecycle records only
    // confirm identity/mode and must not replace previously replayed rows.
    if (event.type === 'session_started' || event.type === 'session_resumed') return;
    if (event.type === 'turn_ended' && event.cost) {
      const { total_usd, formatted } = event.cost;
      // Unpriced models report zero, and a tiny positive total can round to zero.
      if (!Number.isFinite(total_usd) || total_usd <= 0 || /^\$0(?:\.0+)?$/u.test(formatted.trim())) {
        event = { ...event, cost: { ...event.cost, formatted: '' } };
      }
    }
    if (truncated && event.type === 'tool_use_result') {
      this.truncatedTools = new Set(this.truncatedTools).add(event.id);
    }
    if (event.type === 'session_agent_list') {
      const current = new Map(event.agents.map(agent => [agent.agent_id, agent]));
      this.agents = [...new Set([...this.agents.map(agent => agent.agent_id), ...current.keys()])]
        .flatMap(id => current.has(id) ? [current.get(id)!] : []);
    }
    if (event.type === 'session_agent_updated') {
      const index = this.agents.findIndex(agent => agent.agent_id === event.agent.agent_id);
      this.agents = index < 0 ? [...this.agents, event.agent]
        : this.agents.map((agent, i) => i === index ? event.agent : agent);
    }
    const before = this.conversation;
    this.conversation = reduceEvent(before, event);
    if (this.conversation.items === before.items
      && event.type !== 'session_agent_list' && event.type !== 'session_agent_updated') return;
    // The shared reducer updates exactly one existing block in these two
    // cases. Any structural event, including a tool result batched between
    // tokens, must invalidate the grouping even if the next token is live.
    const index = event.type === 'text_delta' ? this.conversation.openAssistantIndex
      : event.type === 'thinking_delta' ? this.conversation.openThinkingIndex : -1;
    const item = this.conversation.items[index];
    const delta = item?.type === 'thinking' || (item?.type === 'narration' && item.role === 'assistant');
    const sameBlock = delta && this.stream?.index === index && before.items.length === this.conversation.items.length
      && before.items[index]?.id === item.id && (event.type !== 'text_delta' || before.openThinkingIndex < 0);
    if (!sameBlock) {
      this.stream = delta ? { index } : undefined;
      this.placementDirty = true;
    }
  }

  private applyPrompt(record: Extract<RemoteRecord, { type: 'prompt' }>): void {
    const before = this.conversation;
    const images = (record.images ?? [])
      .filter((image) => isSupportedImageMediaType(image.media_type))
      .map((image) => ({ media_type: image.media_type, url: `${IMAGE_REF_SCHEME}${image.ref}` }));
    let next = appendUserPrompt(before, record.text, []);
    if (next === before) {
      if (images.length === 0) return; // nothing visible to show
      // An image-only prompt: the shared helper wants text, so build the row by hand in the same shape.
      next = {
        ...before,
        items: [
          ...before.items,
          { type: 'narration', id: `i${before.nextId}`, text: '', strong: true, role: 'user' },
        ],
        openAssistantIndex: -1,
        openThinkingIndex: -1,
        nextId: before.nextId + 1,
      };
    }
    const last = next.items[next.items.length - 1];
    if (last === undefined || last.type !== 'narration') return;
    const items = next.items.slice(0, -1);
    // Prompts have no clock of their own on the wire, so none is shown.
    items.push({ ...last, sentAt: undefined, ...(images.length > 0 ? { images } : {}) });
    this.stream = undefined;
    this.placementDirty = true;
    this.conversation = { ...next, items };
    const meta: PromptMeta = { origin: record.origin, turnId: record.turn_id };
    const deviceName = displayText(record.device_name, 64);
    if (deviceName) meta.deviceName = deviceName;
    const fromBotName = record.origin === 'bot' ? displayText(record.from_bot_name, 60) : '';
    if (fromBotName) meta.fromBotName = fromBotName;
    this.promptMeta = new Map(this.promptMeta).set(last.id, meta);
  }

  private addExtra(kind: ExtraRow['kind'], detail: string): void {
    const items = this.conversation.items;
    const row: ExtraRow = { id: `extra:${this.nextExtra++}`, kind, afterItemId: items[items.length - 1]?.id ?? null };
    if (detail) row.detail = detail;
    this.stream = undefined;
    this.extras = [...this.extras, row];
  }
}

/**
 * The items to render: the conversation's, with a muted note inserted after the
 * item each extra row followed. `describe` supplies the (localized) text.
 */
export function itemsWithExtras(
  items: readonly RunItem[],
  extras: readonly ExtraRow[],
  describe: (extra: ExtraRow) => string,
): RunItem[] {
  if (extras.length === 0) return items.slice();
  const itemIds = new Set(items.map(item => item.id));
  const byAnchor = new Map<string | null, ExtraRow[]>();
  for (const extra of extras) {
    const anchor = extra.afterItemId !== null && itemIds.has(extra.afterItemId) ? extra.afterItemId : null;
    const bucket = byAnchor.get(anchor);
    if (bucket) bucket.push(extra);
    else byAnchor.set(anchor, [extra]);
  }
  const note = (extra: ExtraRow): RunItem => ({ type: 'narration', id: extra.id, text: describe(extra), tone: 'muted' });
  const merged: RunItem[] = (byAnchor.get(null) ?? []).map(note);
  for (const item of items) {
    merged.push(item);
    for (const extra of byAnchor.get(item.id) ?? []) merged.push(note(extra));
  }
  return merged;
}
