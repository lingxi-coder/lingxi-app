#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldPath, getFirestore } from 'firebase-admin/firestore';
import { writeHandleGrams } from '../src/friend-handle-index.mjs';
import { Refusal, resolveTarget } from './teams-migrate-last-message.mjs';

// A profile writes at most 22 entries. Sixteen fit comfortably in a transaction.
const TRANSACTION_SIZE = 16;
const PAGE_SIZE = 256;
const CONCURRENCY = 8;

export async function backfillHandleGrams(db, { apply, progress = () => {} }) {
  const source = db.collection('friendHandleSearch').orderBy(FieldPath.documentId()).select('handleLower');
  let cursor;
  let scanned = 0;
  let indexed = 0;
  for (;;) {
    const page = await (cursor ? source.startAfter(cursor) : source).limit(PAGE_SIZE).get();
    scanned += page.size;
    if (apply) {
      const refs = page.docs.map(doc => doc.ref);
      for (let offset = 0; offset < refs.length; offset += TRANSACTION_SIZE * CONCURRENCY) {
        const work = [];
        for (let start = offset; start < Math.min(refs.length, offset + TRANSACTION_SIZE * CONCURRENCY); start += TRANSACTION_SIZE) {
          const chunk = refs.slice(start, start + TRANSACTION_SIZE);
          work.push(db.runTransaction(async tx => {
            // Re-read inside the transaction so a rename or opt-out cannot restore stale entries.
            const current = (await tx.getAll(...chunk)).filter(doc => doc.exists);
            for (const doc of current) {
              const handle = doc.get('handleLower');
              if (typeof handle !== 'string' || !/^[a-z0-9_]{3,24}$/u.test(handle)) {
                throw new Error(`Invalid handle at ${doc.ref.path}`);
              }
              writeHandleGrams(db, tx, doc.id, undefined, handle);
            }
            return current.length;
          }));
        }
        for (const count of await Promise.all(work)) indexed += count;
      }
      progress(indexed);
    }
    if (page.size < PAGE_SIZE) return { scanned, indexed };
    cursor = page.docs.at(-1);
  }
}

async function main(argv) {
  let target;
  try { target = resolveTarget(argv, process.env); }
  catch (error) { if (!(error instanceof Refusal)) throw error; console.error(error.message); return 1; }
  if (target.help) {
    console.log('Usage: friends-backfill-handle-grams.mjs [--apply] [--project <id>] [--i-understand-this-writes-production]');
    return 0;
  }
  console.log(`Target ${target.projectId} (${target.kind}), ${target.apply ? 'apply' : 'dry run'}`);
  const app = initializeApp({ projectId: target.projectId,
    ...(target.kind === 'production' ? { credential: applicationDefault() } : {}) });
  try {
    const counts = await backfillHandleGrams(getFirestore(app), {
      apply: target.apply, progress: count => console.log(`Indexed ${count} handles`),
    });
    console.log(JSON.stringify(counts));
    return 0;
  } finally { await deleteApp(app); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
