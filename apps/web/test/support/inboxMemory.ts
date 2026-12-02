import { mergeQueuedRead, queuedPreference, rejectedPreferences, type ClaimedIntent, type InboxMetadata, type InboxStorage, type QueuedIntent } from '../../../../packages/inbox/storage';

type Intent = QueuedIntent & { lease?: ClaimedIntent['lease'] };
type Record = InboxMetadata & { queue: Intent[] };

export function memoryInbox() {
  const records = new Map<string, Record>();
  const current = (uid: string) => records.get(uid) ?? { queue: [] };
  function transact<T>(uid: string, reduce: (record: Record) => T, shouldWrite?: (result: T) => boolean): T {
    const copy = structuredClone(current(uid));
    const result = reduce(copy);
    if (!shouldWrite || shouldWrite(result)) records.set(uid, copy);
    return result;
  }
  const storage: InboxStorage = {
    async read(uid, select) { return select(structuredClone(current(uid))); },
    async update(uid, reduce, shouldWrite) { return transact(uid, reduce, shouldWrite); },
    outbox: {
      async count(uid) { return current(uid).queue.length; },
      async preferences(uid) {
        return (await this.preferenceIntents(uid)).map(intent => intent.command);
      },
      async preferenceIntents(uid) {
        return structuredClone(current(uid).queue.flatMap(({ id, command, preferenceDependsOn, preferenceBaseRevision }) =>
          command.action === 'preferences' ? [{ id, command, preferenceDependsOn, preferenceBaseRevision }] : []));
      },
      async admit(uid, intents) {
        return transact(uid, record => {
          for (const intent of intents) {
            const tail = record.queue.at(-1), merged = mergeQueuedRead(tail, intent);
            if (tail && merged) tail.command = merged;
            else {
              if (record.queue.length >= 10_000) throw new Error('INBOX_OUTBOX_FULL');
              record.queue.push(structuredClone(intent));
            }
          }
          return record.queue.length;
        });
      },
      async admitPreference(uid, intent, observedRevision) {
        return transact(uid, record => {
          const next = intent.command;
          const previous = record.queue.slice().reverse().find(({ command }) =>
            command.action === 'preferences' && command.key === next.key && command.generation === next.generation);
          const queued = queuedPreference(intent, previous, observedRevision);
          record.queue.push(queued);
          return { pending: record.queue.length, expected: queued.command.expectedPreferencesRevision };
        });
      },
      async claim(uid, owner) {
        return transact(uid, record => {
          const head = record.queue[0], pending = record.queue.length;
          if (!head) return { pending };
          const now = Date.now();
          if (head.lease && head.lease.owner !== owner && head.lease.until > now) return { pending, busyUntil: head.lease.until };
          const lease = { owner, until: now + 30_000 };
          head.lease = lease;
          return { pending, intent: structuredClone({ ...head, lease }) };
        }, claim => !!claim.intent);
      },
      async finish(uid, claim, outcome) {
        return transact(uid, record => {
          const head = record.queue[0];
          if (head?.id !== claim.id || head.lease?.owner !== claim.lease.owner || head.lease.until !== claim.lease.until)
            return record.queue.length;
          if (outcome.action === 'release') delete head.lease;
          else if (outcome.action === 'replace') record.queue.splice(0, 1, ...outcome.intents);
          else if (outcome.action === 'discardPreferences' && head.command.action === 'preferences') {
            const { key, generation } = head.command;
            const reject = rejectedPreferences(head);
            record.queue = record.queue.filter(item => {
              const { command } = item;
              return command.action !== 'preferences' || command.key !== key || command.generation !== generation || !reject(item);
            });
          } else record.queue.shift();
          return record.queue.length;
        });
      },
    },
  };
  return { records, storage };
}
