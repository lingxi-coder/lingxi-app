import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { hostGates } from './shared-bots.mjs';

const id = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/);
const admission = z
  .object({
    action: z.literal('hostRoom'),
    teamId: id,
    sharedBotId: id,
    deploymentId: id,
    hostSession: id,
    hostId: id,
    accountEpoch: z.number().int().positive().safe(),
  })
  .strict();
const digest = (value) => createHash('sha256').update(value).digest('hex');
function check(condition) {
  if (!condition) throw Error('VOICE_HOST_DENIED');
}

// This ticket authenticates a single published deployment. It cannot be
// used as a participant ticket, nor redeemed by a superseded host process.
async function authorize(db, tx, s, now) {
  const team = db.collection('teams').doc(s.teamId);
  const [t, m, b, d] = await tx.getAll(
    team,
    team.collection('members').doc(s.uid),
    team.collection('sharedBots').doc(s.sharedBotId),
    team.collection('deployments').doc(s.deploymentId),
  );
  const bot = b.data()?.identity,
    dep = d.data();
  check(
    t.data()?.state === 'active' &&
      m.exists &&
      bot?.state === 'published' &&
      bot.teamId === s.teamId &&
      bot.sharedBotId === s.sharedBotId &&
      bot.maintainer.uid === s.uid &&
      bot.maintainer.generation === m.data().generation &&
      bot.activeDeploymentId === s.deploymentId &&
      dep?.enabled === true &&
      dep.ready === true &&
      dep.onlineUntil > now &&
      dep.revision === bot.revision &&
      dep.owner.uid === s.uid &&
      dep.owner.generation === bot.maintainer.generation &&
      dep.sharedBotId === s.sharedBotId &&
      dep.hostId === s.hostId &&
      dep.hostSession === s.hostSession &&
      dep.accountEpoch === s.accountEpoch &&
      (await hostGates(tx, db, [dep], now))[0],
  );
  return { generation: m.data().generation, revision: bot.revision, hostGeneration: dep.hostGeneration };
}
export async function issueHostTicket(db, uid, body, address, clock = Date.now) {
  const { action, ...target } = admission.parse(body);
  const url = new URL(address);
  check(url.protocol === 'wss:' && !url.hash && !url.search && !url.password && !url.username);
  const ticket = randomBytes(32).toString('base64url');
  await db.runTransaction(async (tx) => {
    const scope = { ...target, uid };
    const identity = await authorize(db, tx, scope, clock());
    tx.create(db.collection('voiceHostTickets').doc(digest(ticket)), {
      ...scope,
      ...identity,
      expiresAt: new Date(clock() + 30000),
    });
  });
  return { url: url.href, ticket };
}
export async function redeemHostTicket(db, ticket, clock = Date.now) {
  check(typeof ticket === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(ticket));
  const ref = db.collection('voiceHostTickets').doc(digest(ticket));
  return db.runTransaction(async (tx) => {
    const record = (await tx.get(ref)).data();
    check(record && record.expiresAt.toMillis() > clock());
    const current = await authorize(db, tx, record, clock());
    check(
      current.revision === record.revision &&
        current.generation === record.generation &&
        current.hostGeneration === record.hostGeneration,
    );
    tx.delete(ref);
    const { expiresAt, ...identity } = record;
    return identity;
  });
}
