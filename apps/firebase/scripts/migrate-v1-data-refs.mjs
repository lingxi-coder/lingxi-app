#!/usr/bin/env node
// One-time operator script for the Dataset v2 cutover (D0): rewrites Team messages that carry a v1 `dataRef`
// ({dataset, record, revision, schemaVersion}) into v2 record shares (`resourceRef` + `resourceGrant`).
//
//   migrate-v1-data-refs.mjs --plan                                   > bindings.json   (read-only)
//   lingxi-data migrate-v1 --config core.json --apply --bindings bindings.json > result.json   (core tool)
//   migrate-v1-data-refs.mjs --apply --grants result.json             > report.json
//   migrate-v1-data-refs.mjs --drop-remaining                         > dropped.json    (final cleanup, needs approval)
//
// stdout is only ever JSON (the core tool parses `--plan`); the human summary goes to stderr.
//
// Target: FIRESTORE_EMULATOR_HOST (a local emulator), or `--project <id>` with Application Default Credentials. The project
// is never inferred from configuration. In production, `--apply` and `--drop-remaining` also need `--i-understand-this-writes-production`.
//
// Which messages: only `teams/{team}/conversations/{conversation}/messages/*`, because a v2 share can only target a
// Team conversation (core `Conversation{team, conversation}`, `confirmShareDelivery`). A v1 `dataRef` is written only by a
// member's own `mutate` in a Team (`team-messages.mjs`) and, for a Bot's data-caused reply, by `shared-bots.mjs`. Hosted Bot
// service sessions (`services/{id}/conversations`) take no `mutate`, so none carries one; the scan counts them anyway and
// `--drop-remaining` clears any it finds. Bot-authored messages cannot be shared by a Bot in v2 and are left for `--drop-remaining`.
//
// The scan queries `dataRef != null` per conversation, a single-field query that needs no index. Recalled messages hold `dataRef: null`.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

const PAGE_SIZE = 300;
const ids = /^[A-Za-z0-9_-]{1,64}$/u;
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;

export class Refusal extends Error {}

const usage = `Usage: migrate-v1-data-refs.mjs (--plan | --apply --grants <result.json> | --drop-remaining) [--project <id>] [--i-understand-this-writes-production]
  --plan             Read-only. Prints {"version":1,"bindings":[...]} on stdout and a summary on stderr.
  --apply            Rewrites the messages of the active grants in the core tool's result file. Idempotent.
  --drop-remaining   Final cleanup: deletes every v1 dataRef still left (Team and service conversations).
  Needs FIRESTORE_EMULATOR_HOST (a local emulator), or --project <id> with Application Default Credentials.`;

export function resolveTarget(argv, environment) {
  const options = { mode: undefined, grants: undefined, project: undefined, production: false, help: false };
  const setMode = mode => { if (options.mode && options.mode !== mode) throw new Refusal('Choose one of --plan, --apply, --drop-remaining.'); options.mode = mode; };
  for (let at = 0; at < argv.length; at++) {
    const argument = argv[at];
    if (argument === '--plan') setMode('plan');
    else if (argument === '--apply') setMode('apply');
    else if (argument === '--drop-remaining') setMode('drop');
    else if (argument === '--i-understand-this-writes-production') options.production = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--project' || argument === '--grants') {
      const value = argv[++at];
      if (!value || value.startsWith('--')) throw new Refusal(`${argument} needs a value.`);
      options[argument.slice(2)] = value;
    } else throw new Refusal(`Unknown argument ${argument}. Try --help.`);
  }
  if (options.help) return options;
  if (!options.mode) throw new Refusal('Choose one of --plan, --apply, --drop-remaining.');
  if (options.mode === 'apply' && !options.grants) throw new Refusal('--apply needs --grants <result.json>.');
  if (options.mode !== 'apply' && options.grants) throw new Refusal('--grants only goes with --apply.');
  const emulator = environment.FIRESTORE_EMULATOR_HOST;
  if (emulator) {
    if (!['127.0.0.1', 'localhost'].includes(emulator.split(':')[0])) throw new Refusal(`FIRESTORE_EMULATOR_HOST must be a local address, not ${emulator}.`);
    if (options.production) throw new Refusal('FIRESTORE_EMULATOR_HOST is set: this would not reach production. Unset it to write to production.');
    return { ...options, kind: 'emulator', projectId: options.project ?? environment.GCLOUD_PROJECT ?? 'demo-lingxi-migrate' };
  }
  if (!options.project) throw new Refusal('Refusing to run without a target. Set FIRESTORE_EMULATOR_HOST to a local emulator, or name a project with --project <id>.');
  if (options.mode !== 'plan' && !options.production) throw new Refusal('Writing to a project needs --i-understand-this-writes-production.');
  return { ...options, kind: 'production', projectId: options.project };
}

/** The v1 reference, if `value` is exactly one. */
function v1Reference(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (!isDeepStrictEqual(keys, ['dataset', 'record', 'revision', 'schemaVersion'])) return null;
  const { dataset, record, revision, schemaVersion } = value;
  return ids.test(dataset ?? '') && ids.test(record ?? '') && positive(revision) && positive(schemaVersion)
    ? { dataset, record, revision, schemaVersion } : null;
}

/** Every message of the root's conversations that carries a dataRef, one page at a time. */
async function scan(db, root, visit) {
  for (const team of await db.collection(root).listDocuments()) {
    for (const conversation of await team.collection('conversations').listDocuments()) {
      let after;
      for (;;) {
        let query = conversation.collection('messages').where('dataRef', '!=', null).limit(PAGE_SIZE);
        if (after) query = query.startAfter(after);
        const page = await query.get();
        for (const doc of page.docs) await visit({ root, team: team.id, conversation: conversation.id, doc });
        if (page.size < PAGE_SIZE) break;
        after = page.docs.at(-1);
      }
    }
  }
}

/** A binding for the core tool, or the reason this message gets none. */
function classify({ root, team, conversation, doc }) {
  const m = doc.data();
  if (m.recalled === true) return { skip: 'recalled' };
  if (root !== 'teams') return { skip: 'service conversation: a v2 share cannot target it' };
  if (m.author?.kind !== 'user' || typeof m.author.uid !== 'string' || !m.author.uid) return { skip: `not authored by a member (${m.author?.kind ?? 'no author'}): a v2 share needs its member as issuer` };
  const reference = v1Reference(m.dataRef);
  if (!reference) return { skip: 'malformed dataRef' };
  if (typeof m.text !== 'string') return { skip: 'message has no text' };
  const createdAt = m.createdAt?.toMillis?.();
  if (!Number.isSafeInteger(createdAt)) return { skip: 'message has no timestamp' };
  if (!ids.test(team) || !ids.test(conversation) || !ids.test(doc.id)) return { skip: 'identifier is not a valid Data identifier' };
  return { binding: { team, conversation, message: doc.id, sender: m.author.uid, createdAt, text: m.text, reference } };
}

export async function plan(db, log) {
  const bindings = [], skipped = [], reasons = new Map();
  let withRef = 0, services = 0;
  await scan(db, 'teams', async entry => {
    withRef++;
    const { binding, skip } = classify(entry);
    if (binding) return void bindings.push(binding);
    skipped.push({ team: entry.team, conversation: entry.conversation, message: entry.doc.id, reason: skip });
    reasons.set(skip, (reasons.get(skip) ?? 0) + 1);
  });
  await scan(db, 'services', async () => { services++; });
  log(`${withRef} Team messages carry a v1 dataRef: ${bindings.length} to migrate, ${skipped.length} skipped.`);
  for (const [reason, count] of reasons) log(`  skipped ${count}: ${reason}`);
  for (const item of skipped) log(`  skipped ${item.team}/${item.conversation}/${item.message}: ${item.reason}`);
  log(`${services} service-conversation messages carry a v1 dataRef (never migrated).`);
  log(`Leftovers: ${skipped.length + services} messages keep their v1 dataRef unless --drop-remaining removes it, plus any binding the core tool skips.`);
  return { version: 1, bindings };
}

function changeFor(kind, ...parts) { return `${kind}_${sha(parts.join('/')).slice(0, 40)}`; }

/**
 * Takes `dataRef` off one message and, like an edit in `team-messages.mjs`, writes the change that carries it to every sync path:
 * a change document, the message's own `changeSeq`/`changeId`, and the conversation's `lastChangeSeq`/`lastChange`.
 * `decide(message)` returns `{ status }` to leave it, or `{ fields }` to write them as well.
 */
async function rewrite(db, { root, team, conversation, message }, changeId, decide) {
  const rootRef = db.doc(`${root}/${team}`);
  const chat = rootRef.collection('conversations').doc(conversation);
  const messageRef = chat.collection('messages').doc(message), changeRef = chat.collection('changes').doc(changeId);
  return db.runTransaction(async tx => {
    const [thread, current, change] = await tx.getAll(chat, messageRef, changeRef);
    if (!thread.exists || !current.exists) return { status: 'missing' };
    const m = current.data();
    const decision = decide(m);
    if (decision.status) return decision;
    if (change.exists) return { status: 'conflict', reason: 'its change record exists but the message is not rewritten' };
    const uid = m.author?.kind === 'user' ? m.author.uid : undefined;
    const member = uid ? (await tx.get(rootRef.collection('members').doc(uid))).data() : undefined;
    const changeSeq = thread.data().lastChangeSeq + 1;
    if (!Number.isSafeInteger(changeSeq)) return { status: 'conflict', reason: 'the conversation has no further change sequence' };
    tx.update(messageRef, { dataRef: FieldValue.delete(), ...(decision.fields ?? {}), changeSeq, changeId });
    tx.create(changeRef, { seq: changeSeq, messageId: message, operation: 'edit', actorUid: uid ?? 'migration', generation: member?.generation ?? 0,
      textDigest: sha(typeof m.text === 'string' ? m.text : ''), at: new Date() });
    tx.update(chat, { lastChangeSeq: changeSeq, lastChange: { id: changeId, seq: changeSeq } });
    return { status: decision.done ?? 'rewritten', changeSeq, changeId };
  });
}

function checkResult(value) {
  if (!value || typeof value !== 'object' || value.version !== 1) throw new Refusal('The grants file is not a version 1 result of the core tool.');
  if (value.mode !== 'apply') throw new Refusal(`The grants file is a "${value.mode}" result; only an "apply" result can be applied.`);
  if (!Array.isArray(value.grants)) throw new Refusal('The grants file has no grants list.');
  return value.grants;
}

/** What one active grant entry wants written, or why it cannot be trusted. */
function wanted(entry) {
  const { message, team, conversation, grant, record, messageFields } = entry;
  if (![message, team, conversation].every(value => ids.test(value ?? ''))) return { invalid: 'bad identifiers' };
  const v1 = v1Reference(record && { dataset: record.dataset, record: record.record, revision: record.revision, schemaVersion: record.schemaVersion });
  if (!v1 || record.kind !== 'record') return { invalid: 'record is not a v2 record reference' };
  if (!messageFields || !isDeepStrictEqual(Object.keys(messageFields).sort(), ['resourceGrant', 'resourceRef'])
    || typeof messageFields.resourceGrant !== 'string' || !ids.test(messageFields.resourceGrant) || messageFields.resourceGrant !== grant
    || !isDeepStrictEqual(messageFields.resourceRef, record)) return { invalid: 'messageFields are not the record share of this grant' };
  return { v1, fields: { resourceRef: messageFields.resourceRef, resourceGrant: messageFields.resourceGrant } };
}

export async function apply(db, grants, log) {
  const messages = [], counts = {};
  const note = (entry, status, reason) => {
    counts[status] = (counts[status] ?? 0) + 1;
    messages.push({ team: entry.team, conversation: entry.conversation, message: entry.message, status, ...(reason ? { reason } : {}) });
  };
  for (const entry of grants) {
    if (entry?.status !== 'active') { note(entry ?? {}, 'skipped', entry?.reason ?? entry?.status ?? 'not active'); continue; }
    const want = wanted(entry);
    if (want.invalid) { note(entry, 'invalid', want.invalid); continue; }
    const result = await rewrite(db, { root: 'teams', team: entry.team, conversation: entry.conversation, message: entry.message },
      changeFor('v2ref', entry.team, entry.conversation, entry.message, entry.grant), m => {
        if (m.recalled === true) return { status: 'recalled' };
        const shared = isDeepStrictEqual(m.resourceRef, want.fields.resourceRef) && m.resourceGrant === want.fields.resourceGrant;
        if (shared && (m.dataRef === undefined || m.dataRef === null)) return { status: 'done' };
        if (!isDeepStrictEqual(v1Reference(m.dataRef), want.v1)) return { status: 'conflict', reason: 'the message no longer carries the migrated dataRef' };
        if (m.author?.kind !== 'user') return { status: 'conflict', reason: 'not authored by a member' };
        return { fields: want.fields };
      });
    note(entry, result.status, result.reason);
  }
  const remaining = [];
  await scan(db, 'teams', async ({ team, conversation, doc }) => {
    remaining.push({ team, conversation, message: doc.id, recalled: doc.get('recalled') === true, author: doc.get('author.kind') ?? null });
  });
  log(`Applied ${grants.length} grant entries: ${Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(', ') || 'nothing'}.`);
  for (const item of messages.filter(item => ['conflict', 'invalid', 'missing'].includes(item.status))) log(`  ${item.status} ${item.team}/${item.conversation}/${item.message}${item.reason ? `: ${item.reason}` : ''}`);
  log(`${remaining.length} Team messages still carry a v1 dataRef.`);
  return { version: 1, mode: 'apply', counts, messages, remaining };
}

export async function dropRemaining(db, log) {
  const found = [];
  for (const root of ['teams', 'services']) await scan(db, root, async entry => { found.push(entry); });
  const dropped = [];
  for (const entry of found) {
    const dataRef = entry.doc.get('dataRef');
    const result = await rewrite(db, { root: entry.root, team: entry.team, conversation: entry.conversation, message: entry.doc.id },
      changeFor('v1drop', entry.root, entry.team, entry.conversation, entry.doc.id),
      m => m.dataRef === undefined || m.dataRef === null ? { status: 'gone' } : { fields: {} });
    dropped.push({ root: entry.root, team: entry.team, conversation: entry.conversation, message: entry.doc.id, dataRef, status: result.status === 'rewritten' ? 'dropped' : result.status });
  }
  const counts = {};
  for (const item of dropped) counts[item.status] = (counts[item.status] ?? 0) + 1;
  log(`--drop-remaining: ${found.length} messages with a v1 dataRef found: ${Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(', ') || 'none'}.`);
  return { version: 1, mode: 'drop-remaining', counts, dropped };
}

/** Resolves to the exit code: 0 done, 1 refused, 2 some messages could not be rewritten. */
export async function main(argv, environment = process.env, io = { out: text => process.stdout.write(text), err: text => process.stderr.write(text + '\n') }) {
  let target;
  try { target = resolveTarget(argv, environment); }
  catch (error) { if (!(error instanceof Refusal)) throw error; io.err(error.message); return 1; }
  if (target.help) { io.err(usage); return 0; }
  let grants;
  if (target.mode === 'apply') {
    try { grants = checkResult(JSON.parse(readFileSync(target.grants, 'utf8'))); }
    catch (error) { io.err(error instanceof Refusal ? error.message : `Cannot read ${target.grants}: ${error.message}`); return 1; }
  }
  io.err(target.kind === 'emulator' ? `Target: Firestore emulator ${environment.FIRESTORE_EMULATOR_HOST}, project ${target.projectId}` : `Target: project ${target.projectId}, (default) database`);
  const app = initializeApp({ projectId: target.projectId, ...(target.kind === 'production' ? { credential: applicationDefault() } : {}) }, `migrate-v1-data-refs-${Date.now()}`);
  try {
    const db = getFirestore(app);
    const result = target.mode === 'plan' ? await plan(db, io.err)
      : target.mode === 'apply' ? await apply(db, grants, io.err) : await dropRemaining(db, io.err);
    io.out(JSON.stringify(result) + '\n');
    return ['conflict', 'invalid'].some(status => result.counts?.[status]) ? 2 : 0;
  } finally { await deleteApp(app); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
