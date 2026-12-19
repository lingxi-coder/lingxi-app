import { createHash } from 'node:crypto';
import { rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatReadRequest, ChatReadResult, ChatSourceMessage } from '../../../../../packages/teams/chat-source.js';
import { ATTACHMENT_MESSAGE_BYTES } from '../../../../../packages/teams/attachments.js';
import { readTeamPrivateText, syncTeamDirectory, writeTeamTemporary, TEAM_DATA_REF_BYTES } from './privateStore.js';
import type { BotChatCursor, BotChatScope } from './process.js';

const HISTORY_PAGE = 128;
const INLINE_TAIL = 4;
const MAX_INLINE_ROWS = 512;
const MAX_INLINE_CHANGES = 2048;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
type Read = (request: ChatReadRequest) => Promise<ChatReadResult>;
type SourceScope = Pick<ChatReadRequest, 'teamId' | 'conversationId' | 'generation' | 'postId'>;
export interface HistoryArchive {
  key: string;
  sha256: string;
  throughSeq: number;
  fromChangeSeq: number;
  hasEdits: boolean;
  generation: number;
}

// Keep space for envelope fields and for the base64 file bytes provided to the worker.
const inlineBudget = (carriesFiles: boolean) => TEAM_DATA_REF_BYTES - 65536 -
  (carriesFiles ? Math.ceil(ATTACHMENT_MESSAGE_BYTES / 3) * 4 : 0);
const measuredBytes = (rows: ChatSourceMessage[]) =>
  rows.reduce((bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row)) + 1, 2);

async function readPage(path: string) {
  return Buffer.from(await readTeamPrivateText(path, MAX_PAGE_BYTES));
}

/** Each immutable page is independently durable. A retry can reuse it after rechecking the source head. */
async function historyPage(directory: string, name: string, load: () => Promise<ChatSourceMessage[]>) {
  const path = join(directory, name);
  let bytes: Buffer;
  try { bytes = await readPage(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    bytes = Buffer.from(JSON.stringify(await load()));
    if (bytes.length > MAX_PAGE_BYTES) throw new Error('TEAM_INPUT_CAPACITY');
    const temp = await writeTeamTemporary(directory, bytes.toString('utf8'));
    try {
      // Writers with this key have verified the same source revision. Atomic
      // rename cannot leave a partially written page or an extra hard link.
      await rename(temp, path);
      await syncTeamDirectory(directory);
    } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  return { hash: createHash('sha256').update(bytes).digest(), empty: bytes.equals(Buffer.from('[]')),
    bytes: bytes.length, attachments: bytes.includes(Buffer.from('"attachments":')) };
}

type HistoryStage = { dir: string; publish(): Promise<void>; discard(): Promise<void> };
export async function readBotInput(read: Read, stageFor: (key: string, task: string, source: string) => Promise<HistoryStage>, scoped: SourceScope,
  scope: BotChatScope, cursor: BotChatCursor, taskId: string, messageId: string, to: number,
  withoutMedia: (message: ChatSourceMessage) => ChatSourceMessage) {
  const resumed = cursor.sessionRevision !== 0;
  const from = resumed ? cursor.lastMessageSeq : Math.max(0, to - 200);
  const longRange = resumed && to - from > MAX_INLINE_ROWS;
  let inlineFrom = longRange ? Math.max(from, to - INLINE_TAIL) : from;
  const source = await read(resumed ? { ...scoped, mode: 'range', fromSeqExclusive: inlineFrom, toSeqInclusive: to } :
    { ...scoped, mode: 'recent', throughSeq: to });
  if (!resumed) return { source, changes: [] as ChatSourceMessage[], history: undefined };
  const end = source.lastChangeSeq;
  if (!longRange && end - cursor.lastChangeSeq <= MAX_INLINE_CHANGES) {
    const changes = await read({ ...scoped, mode: 'changes', afterChangeSeq: cursor.lastChangeSeq, throughMessageSeq: from });
    if (changes.lastChangeSeq < end || changes.messages.some(row => row.changeSeq > end)) throw new Error('CHAT_CHANGED');
    const carriesFiles = source.messages.some(row => row.attachments?.length);
    if (measuredBytes(source.messages) + measuredBytes(changes.messages) <= inlineBudget(carriesFiles))
      return { source, changes: changes.messages.map(withoutMedia), history: undefined };
  }

  inlineFrom = Math.max(from, to - INLINE_TAIL);
  const tail = { ...source, messages: source.messages.filter(row => row.seq > inlineFrom) };
  // Pure appends do not change a captured window. Edits and recalls invalidate all partial pages.
  const verify = (part: ChatReadResult) => {
    if (part.lastSeq < source.lastSeq || part.lastChangeSeq - end !== part.lastSeq - source.lastSeq ||
        part.messages.some(row => row.changeSeq > end)) throw new Error('CHAT_CHANGED');
    return part.messages;
  };
  const key = createHash('sha256').update(JSON.stringify([scope.teamId, scope.sharedBotId, scope.conversationId,
    scope.sessionEpoch, scope.sessionPartition ?? null, taskId, cursor.sessionRevision, from, to, end, cursor.lastChangeSeq, inlineFrom, scoped.generation])).digest('hex');
  const task = createHash('sha256').update(JSON.stringify([scope.teamId, scope.sharedBotId, scope.conversationId,
    scope.sessionEpoch, scope.sessionPartition ?? null, taskId])).digest('hex');
  // Later appends leave every historical page intact, including the last partial
  // edits page: its results only concern messages already consumed by this Bot.
  const version = createHash('sha256').update(JSON.stringify([task, scoped.generation, cursor.sessionRevision,
    from, to, inlineFrom, cursor.lastChangeSeq, end - source.lastSeq])).digest('hex');
  const stage = await stageFor(key, task, version);
  const { dir } = stage;
  try {
    const digest = createHash('sha256');
    let hasEdits = false;
    let size = Buffer.byteLength(JSON.stringify(tail.messages));
    let carriesFiles = tail.messages.some(row => row.attachments?.length);
    for (let after = from; after < inlineFrom; after += HISTORY_PAGE) {
      const until = Math.min(after + HISTORY_PAGE, inlineFrom);
      const page = await historyPage(dir, 'm-' + after, async () => {
        const rows = verify(await read({ ...scoped, mode: 'range', fromSeqExclusive: after, toSeqInclusive: until }));
        if (rows.length !== until - after || rows.some((row, i) => row.seq !== after + i + 1)) throw new Error('MESSAGE_GAP');
        return rows;
      });
      digest.update(page.hash);
      size += page.bytes;
      carriesFiles ||= page.attachments;
    }
    for (let after = cursor.lastChangeSeq; after < end; after += HISTORY_PAGE) {
      const until = Math.min(after + HISTORY_PAGE, end);
      const page = await historyPage(dir, 'c-' + after, async () => {
        const rows = verify(await read({ ...scoped, mode: 'changes', afterChangeSeq: after,
          throughChangeSeq: until, throughMessageSeq: from, editsOnly: true }));
        // A message edited on multiple pages is represented by its final source revision.
        return rows.filter(row => row.changeSeq > after && row.changeSeq <= until);
      });
      digest.update(page.hash);
      size += page.bytes;
      carriesFiles ||= page.attachments;
      hasEdits ||= !page.empty;
    }
    async function confirmSource() {
      const seal = verify(await read({ ...scoped, mode: 'byId', messageId }));
      if (seal.length !== 1 || seal[0]?.seq !== to) throw new Error('CHAT_CHANGED');
    }
    const sha256 = digest.digest('hex');
    if (size <= inlineBudget(carriesFiles)) {
      const confirmHash = createHash('sha256');
      async function readInline(name: string): Promise<ChatSourceMessage[]> {
        const bytes = await readPage(join(dir, name));
        confirmHash.update(createHash('sha256').update(bytes).digest());
        return JSON.parse(bytes.toString('utf8'));
      }
      const complete: ChatSourceMessage[] = [];
      const edits = new Map<string, ChatSourceMessage>();
      for (let after = from; after < inlineFrom; after += HISTORY_PAGE)
        complete.push(...await readInline('m-' + after));
      for (let after = cursor.lastChangeSeq; after < end; after += HISTORY_PAGE) {
        const page = await readInline('c-' + after);
        for (const row of page) edits.set(row.messageId, withoutMedia(row));
      }
      if (confirmHash.digest('hex') !== sha256) throw new Error('CHAT_CHANGED');
      await confirmSource();
      complete.push(...tail.messages);
      await stage.discard();
      return { source: { ...source, messages: complete }, changes: [...edits.values()].sort((a, b) => a.seq - b.seq), history: undefined };
    }
    await confirmSource();
    await stage.publish();
    const history: HistoryArchive = { key, sha256, throughSeq: inlineFrom, fromChangeSeq: cursor.lastChangeSeq, hasEdits, generation: scoped.generation };
    return { source: tail, changes: [] as ChatSourceMessage[], history };
  } catch (error) {
    if (error instanceof Error && ['CHAT_CHANGED', 'STALE_MEMBERSHIP', 'MEMBERSHIP_REQUIRED', 'CONVERSATION_REQUIRED',
      'INVALID_SESSION'].includes(error.message)) await stage.discard();
    throw error;
  }
}
