import { validMessageFormats } from './message-format.js';
import { isMentionEntity, MAX_MEMBER_MENTIONS } from './mentions.js';
import type { MemberExecutionCommand, SharedListWrite } from './execution.js';
import { BOT_SCOPE_ENTRIES, type BotScopeNarrowing, type PublishedBotScope } from './bot-scope.js';

type Check = (value: unknown) => boolean;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id: Check = v => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/u.test(v);
const integer: Check = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const positive: Check = v => integer(v) && (v as number) > 0;
const uid: Check = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(v);
const optional = (check: Check): Check => v => v === undefined || check(v);
const oneOf = (...values: string[]): Check => v => typeof v === 'string' && values.includes(v);
const bytes = (v: string) => new TextEncoder().encode(v).length;
const list = (check: Check, min: number, max: number): Check => v => Array.isArray(v) && v.length >= min && v.length <= max && new Set(v).size === v.length && v.every(check);
function shape(fields: Record<string, Check>): Check {
  return v => record(v) && Object.keys(v).every(key => Object.prototype.hasOwnProperty.call(fields, key)) && Object.entries(fields).every(([key, check]) => check(v[key]));
}
/** The largest shared document body the service stores, in UTF-8 bytes. */
export const DOCUMENT_BYTES = 256 * 1024;
/** The longest text of one shared-list item, in UTF-8 bytes, and the most changes one write carries. */
export const LIST_ITEM_BYTES = 500, LIST_CHANGES = 20;
/** The most rows one page of a Bot's auto-reply log has. */
export const TRIAGE_LOG_LIMIT = 50;
/** How many Bots of a Chat may answer one message nobody asked them about (1 to `MAX_REPLIES_LIMIT`, 1 when never set), and what a message that mentions only people does to them. Here, with the checks that use them, so that `execution.ts` re-exports. */
export const MAX_REPLIES_LIMIT = 5;
export const HUMAN_MENTION_MODES = ['quiet', 'judge'] as const;
/** The longest reply a maintainer may approve with their own text, as the service accepts it: trimmed, with something in it, in UTF-8 bytes. */
export const HELD_REPLY_BYTES = 8192;
export const HELD_REPLY_BOT_LIMIT = 8;
const itemText: Check = v => typeof v === 'string' && v.trim().length > 0 && bytes(v) <= LIST_ITEM_BYTES && !v.includes('\0');
const listChange: Check = v => record(v) && (v.op === 'add' ? shape({ op: oneOf('add'), text: itemText })(v)
  : v.op === 'update' ? shape({ op: oneOf('update'), itemId: id, text: optional(itemText), done: optional(d => typeof d === 'boolean') })(v) && (v.text !== undefined || v.done !== undefined)
  : shape({ op: oneOf('remove'), itemId: id })(v));
const listWrite = { expectedDataRevision: integer, changes: (v: unknown) => Array.isArray(v) && v.length >= 1 && v.length <= LIST_CHANGES && v.every(listChange) };
/** One write to a shared list exactly as the service accepts it, from a member or from a Bot's run. */
export const isSharedListWrite = (value: unknown): value is SharedListWrite => shape(listWrite)(value) && record(value) && Object.keys(value).length === 2;
const withFormats = (fields: Record<string, Check>): Check => v => shape({ ...fields, formats: optional(Array.isArray) })(v)
  && record(v) && (v.formats === undefined || validMessageFormats(v.text, v.formats));
const timeZone: Check = v => typeof v === 'string' && v.length <= 128 && /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/u.test(v);
/** A time zone name as member commands carry it. Some hosts report an offset such as `+08:00` instead, which no command accepts. */
export const isTeamTimeZone = (value: unknown): value is string => timeZone(value);
const scheduleScope = { conversationId: id, channelGeneration: optional(positive) };
const scheduleAfter: Check = v => typeof v === 'string' && /^[0-9]{1,16}:[A-Za-z0-9_-]{8,64}$/u.test(v)
  && Number.isSafeInteger(Number(v.split(':', 1)[0]));
const trueFlag: Check = value => value === true;
const scheduleText = (max: number): Check => v => typeof v === 'string' && v.trim().length > 0 && bytes(v.trim()) <= max && !v.includes('\0');
const bool: Check = v => typeof v === 'boolean';
// A Local App id and a dataset id, as the service accepts them. A dataset appears once: a grant names it by its id alone.
const appId: Check = v => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(v);
const dataId: Check = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(v);
const scopeName: Check = v => typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 100 && !/[\u0000-\u001f\u007f]/u.test(v.trim());
const distinct = (key: string, check: Check): Check => v => Array.isArray(v) && v.length <= BOT_SCOPE_ENTRIES && v.every(check) && new Set(v.map(row => (row as Record<string, unknown>)[key])).size === v.length;
/** What a Bot is published with of its maintainer's Desktop, exactly as the service accepts it. */
export const isPublishedBotScope = (value: unknown): value is PublishedBotScope => shape({
  localApps: distinct('id', shape({ id: appId, name: scopeName })),
  datasets: distinct('dataset', shape({ dataset: dataId, write: bool, reportReview: bool })) })(value);
/** A Chat's narrowing of one Bot: a list that is left out does not narrow that kind. */
export const isBotScopeNarrowing = (value: unknown): value is BotScopeNarrowing => shape({
  localApps: optional(list(appId, 0, BOT_SCOPE_ENTRIES)),
  datasets: optional(distinct('dataset', shape({ dataset: dataId }))) })(value);
const sha256: Check = v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
/** A 10 MiB file is fifteen parts of 700 KiB. */
const partIndex: Check = v => integer(v) && (v as number) <= 14;
const partData: Check = value => typeof value === 'string' && value.length >= 4 && value.length <= 955736 && /^[A-Za-z0-9+/]+={0,2}$/u.test(value);
const uploadPage: Check = value => Array.isArray(value) && value.length >= 1 && value.length <= 3 && value.every(partData);
const payloads: Record<string, Check> = {
  listSharedBots: v => shape({ after: optional(id), sharedBotId: optional(id), sharedBotIds: optional(list(id, 1, 50)) })(v)
    && record(v) && [v.after, v.sharedBotId, v.sharedBotIds].filter(Boolean).length <= 1,
  createConversation: shape({ conversationId: id, kind: v => ['bot_dm', 'group', 'channel'].includes(String(v)), title: v => typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 120, participantUids: list(uid, 1, 200), sharedBotIds: list(id, 1, 8) }),
  // Text for Bots, files, or both: a message with neither is an ordinary message and is not a command.
  submit: v => withFormats({ voiceTurn: optional(trueFlag), channelGeneration: optional(positive), channelMode: optional(v => v === 'chat' || v === 'posts'), conversationId: id, messageId: id, changeId: id, text: t => typeof t === 'string' && bytes(t) <= 8192, targets: list(id, 0, 8), replyTo: optional(id), attachments: optional(list(id, 1, 5)), mentionEntities: optional(list(isMentionEntity, 0, MAX_MEMBER_MENTIONS)), timeZone: optional(timeZone) })(v)
    && record(v) && (!v.voiceTurn || ((v.targets as unknown[]).length === 1 && (v.text as string).trim().length > 0
      && !(v.text as string).trim().startsWith('/') && Object.keys(v).every(key => ['voiceTurn', 'conversationId', 'messageId', 'changeId', 'text', 'targets'].includes(key))))
    && (v.attachments !== undefined || ((v.targets as unknown[]).length >= 1 && (v.text as string).length >= 1)),
  listChatSchedules: v => shape({ ...scheduleScope, after: optional(scheduleAfter), summary: optional(trueFlag), scheduleId: optional(id) })(v)
    && record(v) && (!v.scheduleId || (v.after === undefined && v.summary === undefined)),
  changeChatSchedule: v => shape({ ...scheduleScope, scheduleId: id, expectedRevision: positive,
    action: oneOf('update', 'pause', 'resume', 'cancel'), title: optional(v => typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 120 && !v.includes('\0')),
    prompt: optional(scheduleText(8192)), cron: optional(scheduleText(160)), timeZone: optional(timeZone) })(v)
    && record(v) && (v.action === 'update') === [v.title, v.prompt, v.cron, v.timeZone].some(field => field !== undefined),
  createUpload: v => shape({ voiceMessage: optional(trueFlag), channelGeneration: optional(positive), conversationId: id, uploadId: id, name: v => typeof v === 'string' && v.length >= 1 && v.length <= 120 && v === v.trim() && !/[/\\\u0000-\u001f\u007f]/u.test(v) && v !== '.' && v !== '..',
    mime: oneOf('image/png', 'image/jpeg', 'application/pdf', 'text/plain', 'audio/wav', 'video/mp4'), byteLength: v => positive(v) && (v as number) <= 10 * 1024 * 1024, sha256 })(v)
    && record(v) && (v.voiceMessage === undefined || v.mime === 'audio/wav'),
  putUploadParts: shape({ uploadId: id, index: partIndex, data: uploadPage }),
  finalizeUpload: shape({ uploadId: id }),
  cancelUpload: shape({ uploadId: id }),
  readAttachmentParts: v => shape({ attachmentId: id, index: partIndex, metadataOnly: optional(trueFlag), previewOnly: optional(trueFlag) })(v)
    && record(v) && !(v.metadataOnly && v.previewOnly) && (!v.metadataOnly && !v.previewOnly || v.index === 0),
  retryReplyVoice: shape({ taskId: id, changeId: id }),
  revokeAttachment: shape({ channelGeneration: optional(positive), attachmentId: id, changeId: id }),
  pauseSharedBot: shape({ sharedBotId: id, expectedRevision: positive }),
  deleteSharedBot: shape({ sharedBotId: id, expectedRevision: positive }),
  answerWait: withFormats({ channelGeneration: optional(positive), conversationId: id, waitId: id, messageId: id, changeId: id, text: v => typeof v === 'string' && v.length >= 1 && new TextEncoder().encode(v).length <= 8192 }),
  decideWait: shape({ channelGeneration: optional(positive), conversationId: id, waitId: id, messageId: id, changeId: id, decision: v => v === 'approve' || v === 'deny' }),
  cancelTask: shape({ taskId: id }),
  getTask: shape({ taskId: id }),
  listTasks: shape({ conversationId: optional(id), after: optional(id) }),
  listTriage: value => record(value) && ('taskIds' in value
    ? shape({ sharedBotId: id, conversationId: id, taskIds: list(id, 1, TRIAGE_LOG_LIMIT) })(value)
    : shape({ sharedBotId: id, conversationId: optional(id), cursor: optional(id), limit: optional(v => positive(v) && (v as number) <= TRIAGE_LOG_LIMIT) })(value)),
  listHeldReplies: shape({ sharedBotIds: list(id, 1, HELD_REPLY_BOT_LIMIT), conversationId: optional(id) }),
  approveReply: shape({ taskId: id, text: optional(v => typeof v === 'string' && v.trim().length >= 1 && bytes(v.trim()) <= HELD_REPLY_BYTES) }),
  rejectReply: shape({ taskId: id }),
  readArtifact: shape({ artifactId: id, revision: optional(positive) }),
  listArtifactRevisions: shape({ artifactId: id }),
  reviseArtifact: shape({ artifactId: id, expectedRevision: positive, operationId: id, document: shape({
    title: v => typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 120,
    body: v => typeof v === 'string' && v.length >= 1 && bytes(v) <= DOCUMENT_BYTES }) }),
  listOperations: shape({ taskId: id }),
  readList: shape({ sharedBotId: id }),
  writeList: shape({ sharedBotId: id, operationId: id, ...listWrite }),
  listHistory: shape({ sharedBotId: id, beforeRevision: optional(positive) }),
  resolveOperation: shape({ taskId: id, operationId: v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v), resolution: oneOf('succeeded', 'failed') }),
  setConversationPolicy: shape({ channelGeneration: optional(positive), conversationId: id, expectedRevision: integer, targets: list(id, 0, 8) }),
  // `maxReplies` and `humanMentions` are left out by a caller that does not change them.
  setConversationAutoReply: shape({ channelGeneration: optional(positive), conversationId: id, expectedRevision: integer, targets: list(id, 0, 8),
    maxReplies: optional(v => integer(v) && (v as number) >= 1 && (v as number) <= MAX_REPLIES_LIMIT), humanMentions: optional(oneOf(...HUMAN_MENTION_MODES)) }),
  setConversationBotScope: shape({ channelGeneration: optional(positive), conversationId: id, sharedBotId: id, expectedRevision: integer, scope: v => v === null || isBotScopeNarrowing(v) }),
  endTransfer: shape({ transferId: id }),
};
/** Only the current member execution envelope. Unknown fields and retired commands fail closed. */
export function isMemberExecutionCommand(value: unknown): value is MemberExecutionCommand {
  return shape({ schemaVersion: v => v === 1, commandId: id, teamId: id, generation: positive,
    action: v => typeof v === 'string' && Object.prototype.hasOwnProperty.call(payloads, v), payload: v => record(v) })(value)
    && record(value) && payloads[value.action as string]!(value.payload);
}
