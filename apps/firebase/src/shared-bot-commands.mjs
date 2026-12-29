import { z } from 'zod';
import { bidTiers } from './bot-reply-policy.mjs';
import { messageFormatsSchema, validMessageFormats } from './team-message-format.mjs';
import { mentionEntitiesSchema, validMentionEntities } from './team-mentions.mjs';
import { botComputer, deploymentRecord, memberRef, usePolicy } from './team-execution-contract.mjs';
import { attachmentLimits, attachmentTypes } from './team-attachment-limits.mjs';
import { narrowing, publishedScope } from './bot-scope.mjs';
import { delegationAccept, delegationBots, delegationRequestBytes } from './delegations.mjs';

export const executionId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
// A host saves this 32-byte random secret before sending a grant request. It is never a caller-selected raw permit.
const permitNonce = z.string().regex(/^[a-f0-9]{64}$/u);
const text = z.string().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= 8192);
/** A run's reply. A Bot that chose not to answer has none. */
const replyText = z.string().refine(value => Buffer.byteLength(value, 'utf8') <= 8192);
/** A reply as its maintainer edited it before approving it: trimmed, with something to say, and no longer than a run's own. */
const approvedText = z.string().trim().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= 8192);
/** One part of a file or of a handover package: at most 700 KiB of bytes, which with its record stays under Firestore's 1 MiB per document. */
const base64Part = z.string().min(4).max(4 * Math.ceil(attachmentLimits.partBytes / 3)).regex(/^[A-Za-z0-9+/]+={0,2}$/u);
const partIndex = z.number().int().min(0).max(Math.ceil(attachmentLimits.fileBytes / attachmentLimits.partBytes) - 1);
/** A file's own name, never a path. */
const fileName = z.string().min(1).max(120).refine(value => value === value.trim() && !/[/\\\u0000-\u001f\u007f]/u.test(value) && value !== '.' && value !== '..');
const thread = { conversationId: executionId };
const task = { taskId: executionId };
const host = { deploymentId: executionId, hostId: executionId, accountEpoch: positive };
const heartbeat = z.object({ ...host,
    order: z.object({ session: executionId, phase: positive, sequence: positive }).strict().optional(),
    ready: z.boolean(), healthReason: z.enum(['bot', 'runtime', 'model']).optional(), computer: botComputer.optional(), chatSchedules: z.union([z.boolean(), z.literal('unknown')]).optional() }).strict()
    .refine(value => !value.ready || value.healthReason === undefined, 'Only an unhealthy deployment has a health reason');
const unique = values => new Set(values).size === values.length;
export const publishedInput = z.object({
  resourceId: executionId, revision: positive, digest,
  kind: z.enum(['persona', 'file', 'skill']),
  // A digest is a content identity, not permission to widen the source audience.
  sourceAudience: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('owner') }).strict(),
    z.object({ mode: z.literal('team') }).strict(),
    z.object({ mode: z.literal('listed'), members: z.array(memberRef).max(200) }).strict(),
  ]),
}).strict();
const quota = z.number().int().min(1).max(10000);
const examples = z.array(z.string().trim().min(1).refine(value => !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= 2000)).max(3);
// Results lacking explicit provenance remain owner-only and cannot enter a shared Chat.
const outputAudience = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('owner') }).strict(),
  z.object({ mode: z.literal('published_inputs') }).strict(),
]);
const grantIds = z.array(executionId).max(50).refine(unique);
const artifactDocument = z.object({ title: z.string().trim().min(1).max(120), body: z.string().min(1)
  .refine(value => Buffer.byteLength(value, 'utf8') <= 256 * 1024) }).strict();
/** How an interrupted operation may be recovered (detailed design 12.3). */
export const operationCategory = z.enum(['read', 'store_idempotent', 'provider_idempotent', 'queryable', 'unqueryable']);
const logicalStepId = z.string().regex(/^[A-Za-z0-9_.:/-]{1,200}$/u);
const scheduleZone = z.string().trim().min(1).max(128);
const scheduleFields = {
  title: z.string().trim().min(1).max(120).optional(), prompt: text.optional(),
  cron: z.string().trim().min(1).max(160).optional(), timeZone: scheduleZone.optional(),
};
const changeSchedule = { action: z.enum(['update', 'pause', 'resume', 'cancel']),
  scheduleId: executionId, expectedRevision: positive, ...scheduleFields };
const schedulePage = {
  scheduleId: executionId.optional(),
  after: z.string().regex(/^[0-9]{1,16}:[A-Za-z0-9_-]{8,64}$/u)
    .refine(value => Number.isSafeInteger(Number(value.split(':', 1)[0]))).optional(),
};
const validSchedulePage = input => !input.scheduleId || (input.after === undefined && input.summary === undefined);
const validScheduleChange = input => {
  const hasFields = Object.keys(scheduleFields).some(key => input[key] !== undefined);
  if (input.action === 'list') return validSchedulePage(input) && input.expectedRevision === undefined && !hasFields;
  if (input.after !== undefined) return false;
  if (input.action === 'create') return !input.scheduleId && input.expectedRevision === undefined && !!input.title && !!input.cron && !!input.prompt;
  return !!input.scheduleId && input.expectedRevision !== undefined && (input.action === 'update' ? hasFields : !hasFields);
};
/** What a Bot asks another Bot to do: one request of at most `delegationRequestBytes`, never empty. */
const delegationText = z.string().refine(value => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= delegationRequestBytes && !value.includes('\0'));
const delegationCall = { logicalStepId, target: executionId, request: delegationText };
const itemText = z.string().refine(value => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 500 && !value.includes('\0'));
/** The list a Bot shares with its Team: what it is called and what the Bot is told about it. */
// `approval: 'requester'`: a run's change is saved only after the member it works for has approved exactly that change.
const sharedList = z.object({ title: z.string().trim().min(1).max(120), description: z.string().trim().min(1).max(2000),
  approval: z.enum(['none', 'requester']).optional() }).strict();
/** One write to a shared list: 1 to 20 changes applied together or not at all. */
export const listChanges = z.array(z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), text: itemText }).strict(),
  z.object({ op: z.literal('update'), itemId: executionId, text: itemText.optional(), done: z.boolean().optional() }).strict()
    .refine(value => value.text !== undefined || value.done !== undefined, 'An update changes the text or the done state'),
  z.object({ op: z.literal('remove'), itemId: executionId }).strict(),
])).min(1).max(20);
const listWrite = { expectedDataRevision: cursor, changes: listChanges };
/**
 * What a host decided about an unasked task, which step of its judgement decided it, and why: the codes of `packages/teams/execution.ts`
 * (`TRIAGE_ACTIONS`, `TRIAGE_SOURCES`, `TRIAGE_REASONS`), which `test/bot-triage.test.mjs` checks against. Codes only, never model text.
 */
export const triageActions = ['decline', 'run', 'run_may_decline'];
export const triageSources = ['quiet', 'cooldown', 'rule', 'decision', 'fallback'];
export const triageReasons = ['quiet_hours', 'cooldown', 'keyword', 'addressed', 'below_threshold', 'between_thresholds', 'above_threshold', 'decision_unavailable', 'message_unavailable'];
/** The most rows of the auto-reply log one page carries. */
export const triageLogPage = 50;
/**
 * What a host bids for an optional task of a reply round (`reply-rounds.mjs`), best first, and what became of a task in a round: the codes of
 * `packages/teams/execution.ts` (`BID_TIERS`, `ROUND_OUTCOMES`), which `test/reply-rounds.test.mjs` checks against. `addressed` is the service's own tier: a host
 * only sends it for a task the service itself marked as spoken to. `decline` is an abstention.
 */
export { bidTiers };
export const roundOutcomes = ['won', 'lost', 'abstained', 'promoted', 'superseded'];
/** How many Bots of one message a Chat may let answer, and what a message that mentions only people does to its Bots: nothing (`quiet`), or what any message does (`judge`). */
export const maxRepliesLimit = 5;
export const humanMentionModes = ['quiet', 'judge'];
/**
 * What became of a reply the maintainer was asked to approve before it was posted, as the auto-reply log says it: the codes of `packages/teams/execution.ts`
 * (`APPROVAL_OUTCOMES`), which `test/held-replies.test.mjs` checks against. `held` is the reply still waiting.
 */
export const approvalOutcomes = ['held', 'approved', 'rejected', 'timeout', 'superseded'];
/** What a host sends of a run's result: `completeTask` and, for a run that completed, `holdReply`. */
const result = { ...host, ...task, permitId: executionId, text: replyText, finishedAt: cursor, inputGrantIds: grantIds, outputAudience,
  voiceReply: z.object({ mode: z.enum(['follow', 'voice']), preset: digest }).strict().optional(),
  mediaUnsupported: z.literal(true).optional(),
  fileInputLimited: z.literal(true).optional(),
  document: artifactDocument.optional(),
  // The files of Chat messages the model was given as input. Kept only where each is a checked file of the task's conversation.
  readFiles: z.array(z.object({ attachmentId: executionId, sha256: digest }).strict()).min(1).max(5).optional(),
  // The document is the next revision of an existing artifact of this Bot in this Chat, not a new artifact.
  revises: z.object({ artifactId: executionId, expectedRevision: positive }).strict().optional(),
  usage: z.discriminatedUnion('status', [
    z.object({ status: z.literal('missing') }).strict(),
    z.object({ status: z.enum(['partial', 'complete']), inputTokens: cursor, outputTokens: cursor,
      costMicros: cursor.optional(), currency: z.string().length(3).optional() }).strict(),
  ]) };
const pause = { ...host, ...task, permitId: executionId, waitId: executionId, requestDigest: digest, checkpointDigest: digest,
  pausedAt: cursor, expiresInMs: z.number().int().min(60000).max(86400000), dispatchedRequests: cursor,
  inputGrantIds: grantIds, outputAudience };
const payloads = {
  createConversation: z.object({ ...thread, kind: z.enum(['bot_dm', 'group', 'channel']),
    title: z.string().trim().min(1).max(120), participantUids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)).min(1).max(200).refine(unique),
    sharedBotIds: z.array(executionId).min(1).max(8).refine(unique) }).strict(),
  publishSharedBot: z.object({ hostSession: executionId.optional(),
    sharedBotId: executionId, expectedRevision: cursor, name: z.string().trim().min(1).max(80),
    description: z.string().max(500), usePolicy, examples: examples.optional(),
    deployment: deploymentRecord,
    inputs: z.array(publishedInput).min(1).max(50).refine(values => unique(values.map(value => value.resourceId))),
    quotas: z.object({ team: quota, member: quota, bot: quota }).strict(),
    // The Bot keeps one list for the Team. Publishing again keeps its items; leaving this out stops sharing it.
    sharedList: sharedList.optional(),
    // The Bot may answer messages nobody asked it about, in Chats whose members turned that on, at most `daily` runs a day.
    // Leaving it out turns it off.
    autoReply: z.object({ daily: quota }).strict().optional(),
    // The most of its owner's Local Apps and datasets the Bot may use in this Team. Leaving it out shares none of them.
    scope: publishedScope.optional(),
    // Whether other Bots of the Team may hand this Bot part of a request (Bot v3 B8): never (leaving it out), from any Bot of the Team, or from the Bots listed.
    acceptDelegation: z.enum(delegationAccept).optional(),
    acceptFrom: z.array(executionId).min(1).max(delegationBots).refine(unique).optional(),
    // The Bots this Bot may hand part of a request to, and the most delegations it makes a day. Leaving them out delegates to nobody.
    delegateTo: z.array(executionId).min(1).max(delegationBots).refine(unique).optional(),
    delegation: z.object({ daily: quota }).strict().optional(),
  }).strict().refine(value => value.inputs.filter(input => input.kind === 'persona').length === 1, 'Exactly one published persona required')
    .refine(value => (value.acceptDelegation === 'listed') === (value.acceptFrom !== undefined), 'A list of Bots is for acceptDelegation listed, and only for it')
    .refine(value => (value.delegateTo === undefined) === (value.delegation === undefined) && !value.delegateTo?.includes(value.sharedBotId), 'delegateTo and delegation go together, and not to itself'),
  // Handover of a Bot to another member (detailed design 18). The package is the published role and files, in parts of at most 700 KiB.
  putTransferPart: z.object({ transferId: executionId, sharedBotId: executionId, index: z.number().int().min(0).max(7),
    data: base64Part }).strict(),
  offerTransfer: z.object({ transferId: executionId, sharedBotId: executionId, expectedRevision: positive, to: memberRef,
    parts: z.number().int().min(1).max(8), packageDigest: digest }).strict(),
  acceptTransfer: z.object({ transferId: executionId }).strict(),
  readTransferPart: z.object({ transferId: executionId, index: z.number().int().min(0).max(7) }).strict(),
  // The new maintainer publishes exactly what was handed over, from their own deployment.
  completeTransfer: z.object({ hostSession: executionId.optional(), transferId: executionId, deployment: deploymentRecord,
    inputs: z.array(z.object({ resourceId: executionId, revision: positive, digest, kind: z.enum(['persona', 'file', 'skill']) }).strict())
      .min(1).max(50).refine(values => unique(values.map(value => value.resourceId))) }).strict(),
  // The maintainer takes the offer back, or the member it was made to declines it.
  endTransfer: z.object({ transferId: executionId }).strict(),
  getTransfer: z.object({ transferId: executionId }).strict(),
  listSharedBots: z.object({ hostOnly: z.literal(true).optional(), after: executionId.optional(), sharedBotId: executionId.optional(),
    sharedBotIds: z.array(executionId).min(1).max(50).refine(unique).optional() }).strict()
    .refine(value => (!value.hostOnly || value.sharedBotIds || value.sharedBotId) && [value.after, value.sharedBotId, value.sharedBotIds].filter(Boolean).length <= 1),
  pauseSharedBot: z.object({ sharedBotId: executionId, expectedRevision: positive }).strict(),
  deleteSharedBot: z.object({ sharedBotId: executionId, expectedRevision: positive }).strict(),
  heartbeatDeployment: heartbeat.safeExtend({ siblings: z.array(heartbeat).min(1).max(3).optional() }).strict()
    .refine(p => !p.siblings || (p.order && unique([p, ...p.siblings].map(x => x.deploymentId))
      && p.siblings.every(x => x.hostId === p.hostId && x.order?.session === p.order.session
        && x.order.phase === p.order.phase && (x.ready || !!x.healthReason) === (p.ready || !!p.healthReason)))),
  activateDeployment: z.object({ hostSession: executionId.optional(), deploymentId: executionId, hostId: executionId,
    expectedAccountEpoch: positive, newAccountEpoch: positive }).strict()
    .refine(value => value.newAccountEpoch > value.expectedAccountEpoch, 'Account epoch must advance'),
  // A message that asks Bots, carries files, or both. A message with neither is an ordinary message and is not sent here.
  submit: z.object({ ...thread, voiceTurn: z.literal(true).optional(), channelMode: z.enum(['chat', 'posts']).optional(), channelGeneration: positive.optional(), messageId: executionId, changeId: executionId, text: z.string().refine(value => Buffer.byteLength(value, 'utf8') <= 8192),
    targets: z.array(executionId).max(8).refine(unique), approvedAutoReplyBotIds: z.array(executionId).max(8).refine(unique).optional(),
    replyTo: executionId.optional(), timeZone: scheduleZone.optional(),
    mentionEntities: mentionEntitiesSchema.optional(), formats: messageFormatsSchema.optional(),
    attachments: z.array(executionId).min(1).max(attachmentLimits.messageFiles).refine(unique).optional() }).strict()
    .refine(value => !value.voiceTurn || (value.targets.length === 1 && value.text.trim().length > 0 && !value.text.trim().startsWith('/') &&
      Object.keys(value).every(key => ['voiceTurn', 'conversationId', 'messageId', 'changeId', 'text', 'targets'].includes(key))))
    .refine(value => value.targets.length > 0 || value.attachments !== undefined).refine(value => value.text.length > 0 || value.attachments !== undefined)
    .refine(value => validMentionEntities(value.text, value.mentionEntities) && validMessageFormats(value.text, value.formats)),
  // Files in a message (detailed design 19): uploaded for one Chat in parts of at most 700 KiB, checked as a whole, then carried by a message.
  createUpload: z.object({ ...thread, voiceMessage: z.literal(true).optional(), channelGeneration: positive.optional(), uploadId: executionId, name: fileName, mime: z.enum(attachmentTypes),
    byteLength: z.number().int().min(1).max(attachmentLimits.fileBytes), sha256: digest }).strict()
      .refine(p => !p.voiceMessage || p.mime === 'audio/wav'),
  putUploadParts: z.object({ uploadId: executionId, index: partIndex, data: z.array(base64Part).min(1).max(attachmentLimits.writeParts) }).strict(),
  finalizeUpload: z.object({ uploadId: executionId }).strict(),
  cancelUpload: z.object({ uploadId: executionId }).strict(),
  readAttachmentParts: z.object({ attachmentId: executionId, index: partIndex, metadataOnly: z.literal(true).optional(), previewOnly: z.literal(true).optional() })
    .strict().refine(value => !(value.metadataOnly && value.previewOnly) && (!value.metadataOnly && !value.previewOnly || value.index === 0)),
  revokeAttachment: z.object({ attachmentId: executionId, changeId: executionId, channelGeneration: positive.optional() }).strict(),
  publishChannelMessage: z.object({ ...host, ...thread, text, channelMode: z.enum(['chat', 'posts']) }).strict(),
  claimChatSchedule: z.object({ ...host, ...thread, scheduleId: executionId, expectedRevision: positive,
    expectedClockVersion: positive, scheduledFor: positive.nullable(), releasedTaskId: executionId.optional() }).strict(),
  failScheduledPreparation: z.object({ ...host, ...task, failure: z.enum(['retry', 'unsafe']) }).strict(),
  listHostTasks: z.object({ ...host, sharedCursor: z.literal(true).optional(), counterOnly: z.literal(true).optional(), siblings: z.array(z.object(host).strict()).min(1).max(9).optional(), after: z.string().regex(/^\d{1,16}:[A-Za-z0-9_-]{8,64}$/u)
    .refine(value => Number.isSafeInteger(Number(value.split(':', 1)[0]))).optional() }).strict().refine(p => !p.siblings || (!p.counterOnly
      && unique([p, ...p.siblings].map(x => x.deploymentId)) && p.siblings.every(x => x.hostId === p.hostId))),
  startTask: z.object({ ...host, ...task, expectedLastChangeSeq: cursor, expectedMessageSeq: positive.optional(),
    expectedSessionPartition: z.string().regex(/^[a-f0-9]{64}$/u).optional(), permitNonce: permitNonce.optional() }).strict(),
  retryReplyVoice: z.object({ ...task, changeId: executionId }).strict(),
  claimReplyVoice: z.object({ ...host, ...task, attemptId: executionId, preset: digest }).strict(),
  finishReplyVoice: z.object({ ...host, ...task, attemptId: executionId, version: digest,
    wav: z.string().min(64).max(4 * Math.ceil((60 * 32_000 + 44) / 3)).optional() }).strict(),
  prepareTask: z.object({ ...host, ...task }).strict(),
  validateTask: z.object({ ...host, ...task, permitId: executionId, expectedLastChangeSeq: cursor }).strict(),
  checkTask: z.object({ ...host, ...task, permitId: executionId }).strict(),
  completeTask: z.object({ ...result,
    // `declined`: the Bot of an optional task chose not to answer. Nothing is posted, so there is no text or document.
    outcome: z.enum(['completed', 'failed', 'declined']),
  }).strict().refine(value => !value.revises || value.document, 'A revision needs its document')
    .refine(value => value.outcome === 'declined'
      ? value.text === '' && !value.document && !value.readFiles && !value.mediaUnsupported && !value.fileInputLimited
      : value.text.length > 0 || (value.outcome === 'failed' && (value.mediaUnsupported === true || value.fileInputLimited === true) && !value.document && !value.readFiles),
      'Only a declined run has no reply'),
  // A run's finished reply that its maintainer wants to approve before it is posted (the Bot's `approval` setting): exactly what `completeTask` carries for a
  // run that completed, kept by the service instead of posted. Never a failure or a decline: those end as they do without it.
  holdReply: z.object({ ...result, outcome: z.literal('completed') }).strict().refine(value => !value.revises || value.document, 'A revision needs its document')
    .refine(value => value.text.length > 0, 'A held reply has text'),
  // The maintainer's side of it: the replies of one of their Bots that wait (optionally in one Chat), and the decision on one. An approval may carry the
  // text as the maintainer edited it; the document the run made stays as it is.
  listHeldReplies: z.object({ sharedBotIds: z.array(executionId).min(1).max(8).refine(unique), conversationId: executionId.optional() }).strict(),
  approveReply: z.object({ ...task, text: approvedText.optional() }).strict(),
  rejectReply: z.object(task).strict(),
  // The host leaves an optional task unanswered before any model runs: its triage said no, or a later message of the
  // same Chat superseded it.
  declineTask: z.object({ ...host, ...task, reason: z.enum(['triage', 'superseded', 'revoked']) }).strict(),
  // The host says what it decided about an optional task, before it acts on it: the maintainer reads these in the auto-reply log.
  recordTriage: z.object({ ...host, ...task, action: z.enum(triageActions), source: z.enum(triageSources), reason: z.enum(triageReasons).optional(),
    probability: z.number().min(0).max(1).optional() }).strict(),
  // The host's bid for an optional task of a reply round, after judging it (B5): its tier and, when the Decision service judged, the probability. The service
  // settles the round; the host starts the task only once the round has said it won.
  bidReply: z.object({ ...host, ...task, tier: z.enum(bidTiers), score: z.number().min(0).max(1).optional(), source: z.enum(triageSources) }).strict(),
  // The maintainer reads that log for one of their Bots, newest verdict first, optionally for one Chat. `cursor` is the `nextCursor` of the page before.
  listTriage: z.union([
    z.object({ sharedBotId: executionId, conversationId: executionId.optional(), cursor: executionId.optional(),
      limit: z.number().int().min(1).max(triageLogPage).optional() }).strict(),
    z.object({ sharedBotId: executionId, conversationId: executionId,
      taskIds: z.array(executionId).min(1).max(triageLogPage).refine(ids => new Set(ids).size === ids.length) }).strict(),
  ]),
  // A question for the requester, or (M2 Q05) one exact list write the requester is asked to approve.
  pauseTask: z.discriminatedUnion('kind', [
    z.object({ ...pause, kind: z.literal('human_input'),
      question: z.string().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= 2000) }).strict(),
    z.object({ ...pause, kind: z.literal('tool_approval'),
      approval: z.object({ operationId: digest, logicalStepId, ...listWrite }).strict() }).strict(),
    // The run delegated part of the request to another Bot and waits for its reply (Bot v3 B8): the delegation is made with the pause, in one transaction.
    z.object({ ...pause, kind: z.literal('delegation'), delegation: z.object(delegationCall).strict() }).strict(),
  ]),
  // The run delegates part of the request to another Bot and goes on (Bot v3 B8). The one that waits for the reply is `pauseTask` of kind `delegation`.
  delegateTask: z.object({ ...host, ...task, permitId: executionId, ...delegationCall, inputGrantIds: grantIds, outputAudience }).strict(),
  // The run that waited for a reply stops waiting once the time is up; the reply is then posted in the Chat as the Bot's own.
  detachDelegation: z.object({ ...host, ...task, waitId: executionId }).strict(),
  continueTask: z.object({ ...host, ...task, expectedEpoch: positive.max(Number.MAX_SAFE_INTEGER - 1), checkpointDigest: digest,
    reason: z.enum(['answer', 'recovery']), dispatchedRequests: cursor, permitNonce: permitNonce.optional() }).strict(),
  // The operation ledger (M2 Q04). `operationId` is derived from the task and the durable logical step, never from a provider call id.
  recordOperation: z.object({ ...host, ...task, permitId: executionId, operationId: digest, logicalStepId,
    category: operationCategory, tool: z.object({ name: z.string().min(1).max(128), version: z.string().min(1).max(64) }).strict(),
    digest, approvalRef: executionId.optional(), dispatchedAt: cursor }).strict(),
  settleOperation: z.object({ ...host, ...task, permitId: executionId, operationId: digest,
    outcome: z.enum(['succeeded', 'failed', 'unknown']), resultDigest: digest,
    reference: z.string().min(1).max(200).optional(), settledAt: cursor }).strict(),
  // The shared list (M2 Q06). A task's write is the ledger operation `operationId`, recorded before this command.
  readTaskList: z.object({ ...host, ...task, permitId: executionId }).strict(),
  writeTaskList: z.object({ ...host, ...task, permitId: executionId, operationId: digest, ...listWrite }).strict(),
  readList: z.object({ sharedBotId: executionId }).strict(),
  writeList: z.object({ sharedBotId: executionId, operationId: executionId, ...listWrite }).strict(),
  // A page of the list's history; `beforeRevision` is the oldest revision of the page before.
  listHistory: z.object({ sharedBotId: executionId, beforeRevision: positive.optional() }).strict(),
  resolveOperation: z.object({ ...task, operationId: digest, resolution: z.enum(['succeeded', 'failed']) }).strict(),
  listOperations: z.object(task).strict(),
  answerWait: z.object({ ...thread, channelGeneration: positive.optional(), waitId: executionId, messageId: executionId, changeId: executionId, text, formats: messageFormatsSchema.optional() }).strict()
    .refine(value => value.text.trim().length > 0 && validMessageFormats(value.text, value.formats)),
  decideWait: z.object({ ...thread, channelGeneration: positive.optional(), waitId: executionId, messageId: executionId, changeId: executionId,
    decision: z.enum(['approve', 'deny']) }).strict(),
  cancelTask: z.object(task).strict(),
  getTask: z.object(task).strict(),
  getHostTask: z.object({ ...host, ...task }).strict(),
  listTasks: z.object({ conversationId: executionId.optional(), after: executionId.optional() }).strict(),
  listChatSchedules: z.object({ ...thread, channelGeneration: positive.optional(), ...schedulePage, summary: z.literal(true).optional() })
    .strict().refine(validSchedulePage),
  changeChatSchedule: z.object({ ...thread, channelGeneration: positive.optional(), ...changeSchedule }).strict().refine(validScheduleChange),
  hostChatSchedule: z.object({ ...host, ...task, permitId: executionId, logicalStepId: logicalStepId.optional(),
    action: z.enum(['list', 'create', 'update', 'pause', 'resume', 'cancel']), ...schedulePage,
    expectedRevision: positive.optional(), ...scheduleFields }).strict()
    .refine(validScheduleChange).refine(value => (value.action === 'list') === (value.logicalStepId === undefined)),
  readArtifact: z.object({ artifactId: executionId, revision: positive.optional() }).strict(),
  listArtifactRevisions: z.object({ artifactId: executionId }).strict(),
  // A member's edit of a shared document. `expectedRevision` is the revision the edit was made from.
  reviseArtifact: z.object({ artifactId: executionId, expectedRevision: positive, operationId: executionId, document: artifactDocument }).strict(),
  setConversationPolicy: z.object({ ...thread, channelGeneration: positive.optional(), expectedRevision: cursor,
    targets: z.array(executionId).max(8).refine(unique) }).strict(),
  // The Bots of this Chat that may answer messages nobody asked them about. Each must allow it itself. `maxReplies` is how many of them may answer one
  // message (1 when never set) and `humanMentions` what a message that mentions only people does to them; a field left out keeps its value.
  setConversationAutoReply: z.object({ ...thread, channelGeneration: positive.optional(), expectedRevision: cursor, targets: z.array(executionId).max(8).refine(unique),
    maxReplies: z.number().int().min(1).max(maxRepliesLimit).optional(), humanMentions: z.enum(humanMentionModes).optional() }).strict(),
  // What one Bot of this Chat may use here, within what it published: `scope: null` lifts the narrowing.
  setConversationBotScope: z.object({ ...thread, channelGeneration: positive.optional(), sharedBotId: executionId, expectedRevision: cursor, scope: narrowing.nullable() }).strict(),
};
export const sharedBotCommand = z.discriminatedUnion('action', Object.entries(payloads).map(([action, payload]) => z.object({
  schemaVersion: z.literal(1), commandId: executionId, teamId: executionId,
  generation: positive, action: z.literal(action), payload,
}).strict()));
/** The same commands addressed to a hosted Bot service (`hosted-bot-service.mjs`): `serviceId` names the scope and `generation` is the caller's entitlement. */
export const serviceBotCommand = z.discriminatedUnion('action', Object.entries(payloads).map(([action, payload]) => z.object({
  schemaVersion: z.literal(1), commandId: executionId, serviceId: executionId,
  generation: positive, action: z.literal(action), payload,
}).strict()));
export const executionActions = new Set(Object.keys(payloads));
export const definitionDigest = digest;
