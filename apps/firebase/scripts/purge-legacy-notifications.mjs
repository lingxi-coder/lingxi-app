import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldPath, getFirestore } from 'firebase-admin/firestore';
import { isNotification, retireNotification, runNotificationTransaction } from '../src/notifications.mjs';

const oldCollections = ['inboxNotices', 'inboxDeliveryKeys', 'inboxRetention', 'pushAttempts'];

function obsolete(doc) {
  const segments = doc.ref.path.split('/');
  const collection = doc.ref.parent.id;
  if (collection === 'pushAttempts')
    return segments.length === 6 && segments[0] === 'teams' && segments[2] === 'conversations';
  if (segments.length !== 4 || segments[0] !== 'users') return false;
  if (collection === 'inboxRetention')
    return /^(?:head|[0-9]+|notifications|notification-(?:0|[1-9][0-9]{0,2}))$/u.test(doc.id);
  const data = doc.data();
  if (!isNotification(data)) return true;
  return collection === 'inboxNotices' && typeof data.key === 'string' && data.key.startsWith('assistant:') &&
    (data.kind === 'approval' || data.kind === 'input') && data.assistantActionId === undefined &&
    /^action:[0-9]{1,16}$/u.test(data.sourceEventId);
}

export async function purgeLegacyNotifications(db, apply = false) {
  const result = {};
  for (const collection of oldCollections) {
    const query = db.collectionGroup(collection).orderBy(FieldPath.documentId()).limit(100);
    let after, count = 0;
    for (;;) {
      const page = (await (after ? query.startAfter(after) : query).get()).docs;
      const old = page.filter(obsolete);
      count += apply && old.length ? await runNotificationTransaction(db, async tx => {
        const current = (await tx.getAll(...old.map(doc => doc.ref))).filter(doc => doc.exists && obsolete(doc));
        for (const doc of current) {
          if (collection === 'inboxNotices' && isNotification(doc.data()))
            retireNotification(tx, doc.ref.parent.parent, doc);
          else tx.delete(doc.ref);
        }
        return current.length;
      }) : old.length;
      if (page.length < 100) break;
      after = page.at(-1);
    }
    result[collection] = count;
  }
  return result;
}

async function run() {
  const { values: { project, apply, development } } = parseArgs({ options: {
    project: { type: 'string' }, apply: { type: 'boolean' }, development: { type: 'boolean' }
  } });
  const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
  if (!project || !/^[a-z][a-z0-9-]{4,29}$/u.test(project)) throw new Error('Select a project with --project.');
  if (apply && (emulator ? !project.startsWith('demo-') : !development || project === 'lingxi-5e4b2'))
    throw new Error('Apply requires a demo emulator project or an explicitly selected development project.');
  const app = initializeApp({ projectId: project });
  try {
    console.log(JSON.stringify({ project, dryRun: !apply, ...(await purgeLegacyNotifications(getFirestore(app), apply)) }));
  } finally {
    await deleteApp(app);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
