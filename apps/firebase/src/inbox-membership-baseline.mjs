import { millis } from './inbox-model.mjs';

export const membershipBaselineIndex = { collectionGroup: 'messages', queryScope: 'COLLECTION', fields: [
  { fieldPath: 'createdAt', order: 'ASCENDING' }, { fieldPath: 'seq', order: 'ASCENDING' }
] };

const pageSize = 64;

export async function membershipReadBaseline(tx, thread, lastSeq, joinedAt, cost) {
  const start = millis(joinedAt);
  if (!start || !lastSeq) return 0;
  // Some sources lack an admission checkpoint. The timestamp-leading index skips the entire old
  // history. Find the smallest sequence in the remaining range, even across pages with reordered times.
  const afterAdmission = thread.collection('messages').where('createdAt', '>=', new Date(start))
    .orderBy('createdAt').orderBy('seq').select('createdAt', 'seq');
  let page = await tx.get(afterAdmission.where('seq', '<=', lastSeq).limit(pageSize));
  if (page.empty) return lastSeq;
  let earliest = lastSeq;
  for (;;) {
    cost.logicalCanonicalReads += page.size;
    earliest = Math.min(earliest, ...page.docs.map(doc => doc.data().seq));
    if (earliest === 1 || page.size < pageSize) return earliest - 1;
    page = await tx.get(afterAdmission.where('seq', '<', earliest).startAfter(page.docs.at(-1)).limit(pageSize));
  }
}
