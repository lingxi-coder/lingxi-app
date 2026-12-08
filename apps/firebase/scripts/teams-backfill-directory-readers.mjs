#!/usr/bin/env node
// One-off backfill of `{teams,services}/{id}/sharedBots/{botId}.directoryReaders`, which the paged `listSharedBots` now queries.
//
// A Bot published before the field existed holds none, and an `array-contains-any` query on the field never returns it, so it
// drops out of the Bot list of every member and of its own maintainer on Web, iOS and Android until it is published again. This
// sets the value `publish` and `acceptTransfer` give it (see `directoryReaders` in src/shared-bots.mjs).
//
// Dry run by default: it prints a summary and writes nothing. With --apply it writes only `directoryReaders`, at most 400 writes
// per batch, each only if the Bot is unchanged since it was read. Running it again finds nothing to do. Targets, as
// teams-migrate-last-message.mjs:
//
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/teams-backfill-directory-readers.mjs [--apply] [--project <id>]
//   node scripts/teams-backfill-directory-readers.mjs --project <id> --i-understand-this-writes-production [--apply]
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldPath, getFirestore } from 'firebase-admin/firestore';
import { BATCH_SIZE, Refusal, resolveTarget } from './teams-migrate-last-message.mjs';
import { directoryReaders } from '../src/shared-bots.mjs';

const PAGE_SIZE = 300;

/** Every shared Bot of every Team and hosted service without directory readers, with the value it gets. Nothing is written. */
export async function planDirectoryReaders(db) {
  const plan = { scanned: 0, set: 0, skipped: 0, updates: [] };
  for (const scope of ['teams', 'services']) {
    for (const root of await db.collection(scope).listDocuments()) {
      let after;
      for (;;) {
        let query = root.collection('sharedBots').orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
        if (after) query = query.startAfter(after);
        const page = await query.get();
        for (const bot of page.docs) {
          plan.scanned++;
          if (bot.get('directoryReaders') !== undefined) { plan.set++; continue; }
          const identity = bot.get('identity');
          if (!identity?.maintainer || !identity?.usePolicy) { plan.skipped++; continue; }
          plan.updates.push({ ref: bot.ref, path: bot.ref.path, updateTime: bot.updateTime, directoryReaders: directoryReaders(identity) });
        }
        if (page.size < PAGE_SIZE) break;
        after = page.docs.at(-1);
      }
    }
  }
  return plan;
}

/** Write the plan, at most `BATCH_SIZE` to a batch; a Bot changed since it was read fails its batch (run again). */
export async function applyDirectoryReaders(db, updates) {
  for (let from = 0; from < updates.length; from += BATCH_SIZE) {
    const batch = db.batch();
    for (const update of updates.slice(from, from + BATCH_SIZE))
      batch.update(update.ref, { directoryReaders: update.directoryReaders }, { lastUpdateTime: update.updateTime });
    await batch.commit();
  }
  return updates.length;
}

export function describeDirectoryReaders(plan, applied) {
  const lines = [`${plan.scanned} shared Bots: ${plan.set} already set, ${plan.updates.length} ${applied ? 'set' : 'to set'}, ${plan.skipped} without an identity.`];
  if (!applied && plan.updates.length) lines.push('Dry run: nothing was written. Run again with --apply to write.');
  return lines;
}

const usage = `Usage: teams-backfill-directory-readers.mjs [--apply] [--project <id>] [--i-understand-this-writes-production]
  Dry run unless --apply. Needs FIRESTORE_EMULATOR_HOST (a local emulator), or --project <id> together with
  --i-understand-this-writes-production for that project's (default) database.`;

/** Run the script. Resolves to the exit code: 0 done, 1 refused. */
export async function main(argv, environment = process.env, log = console.log) {
  let target;
  try { target = resolveTarget(argv, environment); }
  catch (error) { if (!(error instanceof Refusal)) throw error; log(error.message); return 1; }
  if (target.help) { log(usage); return 0; }
  log(target.kind === 'emulator' ? `Target: Firestore emulator ${environment.FIRESTORE_EMULATOR_HOST}, project ${target.projectId}` : `Target: PRODUCTION project ${target.projectId}, (default) database`);
  const app = initializeApp({ projectId: target.projectId, ...(target.kind === 'production' ? { credential: applicationDefault() } : {}) }, `teams-backfill-directory-readers-${Date.now()}`);
  try {
    const db = getFirestore(app);
    const plan = await planDirectoryReaders(db);
    if (target.apply) await applyDirectoryReaders(db, plan.updates);
    for (const line of describeDirectoryReaders(plan, target.apply)) log(line);
    return 0;
  } finally { await deleteApp(app); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
