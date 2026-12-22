import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { activeChannelGeneration, channelGrant } from './team-duties.mjs';
import { currentHost, hostGates, hash } from './shared-bots.mjs';
import { publishedInputPermits, sharedBotPermits } from './team-execution-contract.mjs';
import { voiceSeat } from './voice-seat.mjs';
import { mayPost } from './channel-settings.mjs';

const segment = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/);
const join = z
  .object({
    action: z.literal('joinRoom'),
    teamId: segment,
    conversationId: segment,
    generation: z.number().int().positive().safe(),
    channelGeneration: z.number().int().positive().safe().optional(),
  })
  .strict();
const digest = (text) => createHash('sha256').update(text).digest('hex');
function required(value) {
  if (!value) throw new Error('CALL_NOT_ADMITTED');
}
// Bot maintainers may read a conversation for review without joining it.
// A microphone requires both a current reader and a human participant.
function readerIn(chat, uid) {
  return Array.isArray(chat?.memberUids) && chat.memberUids.includes(uid);
}
// Speech has no parent channel post. Apply the same standalone sender
// policy to people and Bots, including on the committed transaction snapshot.
function maySpeak(chat, principal) {
  if (!Array.isArray(chat?.participants) || !chat.participants.includes(principal)) return false;
  if (chat.kind === 'group') return true;
  if (chat.kind !== 'channel') return false;
  const rule = chat.posting;
  if (rule && rule.senders !== 'all' && (rule.senders !== 'selected' || !Array.isArray(rule.selected))) return false;
  return mayPost(chat, principal);
}
function allowed(scope, member, chat) {
  if (
    !member ||
    member.generation !== scope.generation ||
    !readerIn(chat, scope.uid) ||
    !maySpeak(chat, 'user:' + scope.uid)
  )
    return false;
  if (chat.kind === 'group') return scope.channelGeneration === undefined;
  return !!scope.channelGeneration && activeChannelGeneration(chat, scope.uid) === scope.channelGeneration;
}
function refs(db, scope) {
  const team = db.collection('teams').doc(scope.teamId);
  return {
    team,
    member: team.collection('members').doc(scope.uid),
    chat: team.collection('conversations').doc(scope.conversationId),
  };
}

/** Only an authenticated Teams request can issue a single-use room ticket.
 * The operator sets the endpoint. No user-supplied destination is accepted. */
export async function issueRoomTicket(db, uid, body, origin, clock = Date.now) {
  const { action, ...target } = join.parse(body);
  const scope = { uid, ...target };
  const { team, member, chat } = refs(db, scope);
  const url = new URL(origin);
  required(url.protocol === 'wss:' && !url.username && !url.password && !url.search && !url.hash);
  const ticket = randomBytes(32).toString('base64url');
  await db.runTransaction(async (tx) => {
    const [t, m, c] = await tx.getAll(team, member, chat);
    required(t.data()?.state === 'active' && allowed(scope, m.data(), c.data()));
    tx.create(db.collection('voiceTickets').doc(digest(ticket)), { ...scope, expiresAt: new Date(clock() + 30000) });
  });
  return { url: url.href, ticket };
}

export async function redeemRoomTicket(db, ticket, clock = Date.now) {
  required(typeof ticket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(ticket));
  const ref = db.collection('voiceTickets').doc(digest(ticket));
  return db.runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    required(data && data.expiresAt.toMillis() > clock());
    const { expiresAt, ...scope } = data;
    const { team, member, chat } = refs(db, scope);
    const [t, m, c] = await tx.getAll(team, member, chat);
    required(t.data()?.state === 'active' && allowed(scope, m.data(), c.data()));
    tx.delete(ref);
    return { ...scope, device: randomBytes(16).toString('hex'), displayName: m.data().displayName || 'Member' };
  });
}

// Capture the policy the round actually used. Renewals and new chat messages
// do not change it. Compare it again inside the quota transaction, where a
// transfer or a policy update might already be visible before the listener.
function channelPolicy(chat) {
  return [
    chat?.kind,
    chat?.participants,
    chat?.memberUids,
    chat?.channelMemberGenerations,
    chat?.channelGrants,
    chat?.posting,
    chat?.autoReply,
    chat?.executionPolicy,
    chat?.botScopes,
  ];
}
function deploymentPolicy(d) {
  return [
    d?.ready,
    d?.enabled,
    d?.hostId,
    d?.hostGeneration,
    d?.hostSession,
    d?.accountEpoch,
    d?.revision,
    d?.owner,
    d?.sharedBotId,
  ];
}

/** Materialize only admission data. A lost policy listener ends the call. */
export async function watchRoomAuthority(db, scope, provider, changed, lost, candidate) {
  const { team, chat } = refs(db, scope);
  const members = new Map(),
    bots = new Map(),
    labels = new Map();
  let conversation,
    teamPresent = false,
    stopped = false;
  const stops = [];
  const close = () => {
    stopped = true;
    for (const off of stops) off();
  };
  const grants = new Map(),
    deployments = new Map();
  const channels = [
    team,
    chat,
    team.collection('members'),
    team.collection('sharedBots'),
    team.collection('deployments'),
  ];
  const assign = [
    (snap) => {
      teamPresent = snap.data()?.state === 'active';
    },
    (snap) => {
      conversation = snap.data();
    },
    (snap) => {
      members.clear();
      for (const doc of snap.docs) members.set(doc.id, doc.data());
    },
    (snap) => {
      bots.clear();
      labels.clear();
      grants.clear();
      for (const doc of snap.docs) {
        const { identity, name, description } = doc.data();
        grants.set(doc.id, doc.data().grants);
        bots.set(doc.id, identity);
        labels.set(doc.id, { name, description: description ?? '' });
      }
    },
    (snap) => {
      deployments.clear();
      for (const doc of snap.docs) deployments.set(doc.id, doc.data());
    },
  ];
  let initialized = false,
    failed = false;
  // Watch only this conversation's host leases. A renewal reschedules the
  // safety deadline without interrupting current speech or resetting consent.
  const presence = new Map();
  let expiry;
  let online = '';
  const currentDeployment = (id) => {
    const b = bots.get(id);
    const d = deployments.get(b?.activeDeploymentId);
    if (
      !d?.enabled ||
      !d.ready ||
      d.sharedBotId !== id ||
      d.revision !== b?.revision ||
      d.owner?.uid !== b.maintainer.uid ||
      d.owner.generation !== b.maintainer.generation ||
      !d.hostId ||
      !d.hostSession ||
      !conversation?.participants?.includes('shared_bot:' + id)
    )
      return;
    return d;
  };
  const leaseKey = (d) => hash([d.owner.uid, d.hostId]);
  const validUntil = (id) => {
    const d = currentDeployment(id);
    if (!d) return 0;
    const lease = presence.get(leaseKey(d))?.lease;
    if (!currentHost(d, lease, Date.now())) return 0;
    const end = Math.min(d.onlineUntil, lease.until);
    return Number.isSafeInteger(end) ? end : 0;
  };
  const publishAvailability = () => {
    if (stopped) return;
    clearTimeout(expiry);
    const now = Date.now(),
      ready = [];
    let first = Infinity;
    for (const id of bots.keys()) {
      const end = validUntil(id);
      if (end > now) {
        ready.push(id);
        first = Math.min(first, end);
      }
    }
    if (Number.isFinite(first)) {
      expiry = setTimeout(publishAvailability, Math.min(2147483647, first - now + 1));
      expiry.unref();
    }
    const next = JSON.stringify(ready);
    if (initialized && next !== online) changed();
    online = next;
  };
  const refreshPresence = () => {
    const keys = new Set(),
      starts = [];
    for (const id of bots.keys()) {
      const d = currentDeployment(id);
      if (!d) continue;
      const key = leaseKey(d);
      keys.add(key);
      if (presence.has(key)) continue;
      const state = {};
      presence.set(key, state);
      starts.push(
        new Promise((resolve, reject) => {
          state.resolve = resolve;
          state.stop = db.doc('botHostPresence/' + key).onSnapshot(
            (doc) => {
              if (stopped || presence.get(key) !== state) return;
              try {
                state.lease = doc.data();
                publishAvailability();
                resolve();
              } catch {
                failed = true;
                reject(Error('CALL_ACCESS_LOST'));
                if (initialized) lost();
              }
            },
            () => {
              failed = true;
              reject(Error('CALL_ACCESS_LOST'));
              if (initialized) lost();
            },
          );
        }),
      );
    }
    for (const [key, state] of presence)
      if (!keys.has(key)) {
        presence.delete(key);
        state.stop();
        state.resolve();
      }
    publishAvailability();
    return Promise.all(starts);
  };
  stops.push(() => {
    clearTimeout(expiry);
    for (const item of presence.values()) {
      item.stop();
      item.resolve();
    }
    presence.clear();
  });
  let previous = '';
  const policyState = () =>
    JSON.stringify([
      teamPresent,
      channelPolicy(conversation),
      (conversation?.participants ?? []).map((key) => {
        if (key.startsWith('user:')) {
          const member = members.get(key.slice(5));
          return [key, member?.generation, member?.role];
        }
        if (!key.startsWith('shared_bot:')) return key;
        const id = key.slice('shared_bot:'.length);
        const bot = bots.get(id);
        const deployment = currentDeployment(id);
        return [
          key,
          bot,
          grants.get(id),
          labels.get(id),
          deploymentPolicy(deployment),
          members.get(bot?.maintainer?.uid)?.generation,
          deployment && provider.destination(id, bot, deployment),
        ];
      }),
    ]);
  const checkPolicy = () => {
    if (stopped) return;
    const next = policyState();
    if (previous === next) return;
    previous = next;
    if (initialized) changed();
  };
  try {
    await Promise.all(
      channels.map(
        (ref, i) =>
          new Promise((resolve, reject) => {
            stops.push(
              ref.onSnapshot(
                (snapshot) => {
                  if (stopped) return;
                  try {
                    assign[i](snapshot);
                    if (initialized) void refreshPresence().catch(lost);
                    checkPolicy();
                    resolve();
                  } catch {
                    failed = true;
                    reject(new Error('CALL_ACCESS_LOST'));
                    if (initialized) lost();
                  }
                },
                () => {
                  failed = true;
                  reject(new Error('CALL_ACCESS_LOST'));
                  if (initialized) lost();
                },
              ),
            );
          }),
      ),
    );
    await refreshPresence();
    if (failed) throw new Error('CALL_ACCESS_LOST');
    initialized = true;
    // The registry notifies the whole team. Only this channel's exact
    // publication epochs can interrupt a pending room approval.
    stops.push(provider.subscribe(checkPolicy, lost));
  } catch (e) {
    close();
    throw e;
  }
  const reader = (uid) => members.get(uid);
  const participant = (uid) =>
    !stopped && teamPresent && !!reader(uid) && readerIn(conversation, uid) && maySpeak(conversation, 'user:' + uid);
  const identity = (uid) => ({ uid, generation: reader(uid)?.generation });
  const available = (bot) => {
    const b = bots.get(bot);
    return (
      b?.state === 'published' &&
      b.sharedBotId === bot &&
      b.teamId === scope.teamId &&
      validUntil(bot) > Date.now() &&
      readerIn(conversation, b.maintainer.uid) &&
      maySpeak(conversation, 'shared_bot:' + bot) &&
      reader(b.maintainer.uid)?.generation === b.maintainer.generation &&
      provider.destination(bot, b, deployments.get(b.activeDeploymentId))
    );
  };
  const canUse = (uid, bot) => {
    try {
      return (
        participant(uid) &&
        !!available(bot) &&
        sharedBotPermits(bots.get(bot), identity(uid)) &&
        Array.isArray(grants.get(bot)) &&
        grants.get(bot).every((g) => publishedInputPermits(g, identity(uid)))
      );
    } catch {
      return false;
    }
  };
  // Check the committed audience and publication before disclosing a transcript.
  // Run the same checks again when reserving quota for an actual reply.
  async function authorize(bot, who, signal, audience, reserve) {
    if (!host.current(who) || !canUse(who.uid, bot) || signal.aborted) return false;
    const saved = bots.get(bot),
      target = host.destination(bot),
      now = Date.now();
    if (
      !target ||
      !audience.some((m) => m.uid === who.uid) ||
      audience.some((m) => !host.current(m) || !canUse(m.uid, bot))
    )
      return false;
    const expectedChannel = hash(channelPolicy(conversation));
    const expectedDeployment = hash(deploymentPolicy(currentDeployment(bot)));
    const expectedGrants = hash(grants.get(bot));
    const people = [...new Set([...audience.map((m) => m.uid), saved.maintainer.uid])];
    const day = new Date(now).toISOString().slice(0, 10);
    // Exactly the same daily counter as an unasked text reply. No voice
    // draft, speech or media is written with the reservation.
    const counter = team.collection('requestQuotas').doc(hash([day, 'auto', bot]));
    const admitted = await db.runTransaction(
      async (tx) => {
        const [botDoc, d, q, channel, root, ...readers] = await tx.getAll(
          team.collection('sharedBots').doc(bot),
          team.collection('deployments').doc(saved.activeDeploymentId),
          counter,
          chat,
          team,
          ...people.map((uid) => team.collection('members').doc(uid)),
        );
        const currentMembers = new Map(people.map((uid, index) => [uid, readers[index].data()]));
        const row = botDoc.data(),
          deployment = d.data(),
          limit = row?.autoReply?.daily,
          used = q.data()?.used ?? 0;
        if (
          signal.aborted ||
          root.data()?.state !== 'active' ||
          hash(channelPolicy(channel.data())) !== expectedChannel ||
          hash(deploymentPolicy(deployment)) !== expectedDeployment ||
          audience.some((m) => !allowed(m, currentMembers.get(m.uid), channel.data())) ||
          !row ||
          hash(row.identity) !== hash(saved) ||
          hash(row.grants) !== expectedGrants ||
          currentMembers.get(saved.maintainer.uid)?.generation !== saved.maintainer.generation ||
          !maySpeak(channel.data(), 'shared_bot:' + bot) ||
          !readerIn(channel.data(), saved.maintainer.uid) ||
          !channel.data()?.autoReply?.targets?.includes(bot) ||
          !deployment?.enabled ||
          !deployment.ready ||
          deployment.onlineUntil <= Date.now() ||
          deployment.owner?.uid !== saved.maintainer.uid ||
          deployment.owner.generation !== saved.maintainer.generation ||
          deployment.sharedBotId !== bot ||
          deployment.revision !== saved.revision ||
          !deployment.hostSession ||
          !(await hostGates(tx, db, [deployment], Date.now()))[0] ||
          !Number.isSafeInteger(limit) ||
          !Number.isSafeInteger(used) ||
          used < 0 ||
          used >= limit
        )
          return false;
        if (reserve) tx.set(counter, { day, used: used + 1, limit });
        return true;
      },
      { readOnly: !reserve },
    );
    return admitted && !signal.aborted && host.current(who) && target === host.destination(bot) && canUse(who.uid, bot);
  }
  const host = {
    participant,
    canInvite: canUse,
    current: (m) =>
      scope.teamId === m.teamId &&
      scope.conversationId === m.conversationId &&
      participant(m.uid) &&
      allowed(m, reader(m.uid), conversation),
    canManage: (uid, bot) =>
      participant(uid) &&
      (bots.get(bot)?.maintainer.uid === uid ||
        (conversation.kind === 'channel' &&
          channelGrant(conversation, uid, reader(uid)).duties.includes('manageBots'))),
    destination: (bot) =>
      available(bot)
        ? JSON.stringify([
            bots.get(bot).revision,
            bots.get(bot).activeDeploymentId,
            deployments.get(bots.get(bot).activeDeploymentId)?.hostGeneration,
            provider.destination(bot, bots.get(bot), currentDeployment(bot)),
            conversation.autoReply,
            conversation.botScopes?.[bot],
            conversation.executionPolicy,
          ])
        : undefined,
    conversation: () => conversation,
    bots: () => [...bots.keys()].filter(available).map((sharedBotId) => ({ sharedBotId, ...labels.get(sharedBotId) })),
    addressees: () =>
      [...labels]
        .filter(([id]) => conversation?.participants?.includes('shared_bot:' + id))
        .map(([sharedBotId, label]) => ({ sharedBotId, name: label.name })),
    candidate: (bot, speaker) => (canUse(speaker.uid, bot) ? candidate(bot, speaker) : undefined),
    mayBid: (bot, speaker, signal, audience) => authorize(bot, speaker, signal, audience, false),
    mentionsPerson: (text) => [...members.values()].some((m) => m.displayName && text.includes('@' + m.displayName)),
    transcribe: (...args) => provider.transcribe(...args),
    async permit(bot, who, id, hold, signal, audience) {
      return (await authorize(bot, who, signal, audience, true)) && provider.permit(bot, who, id, hold, signal);
    },
    speak: (...args) => provider.speak(...args),
    ...(provider.original && { original: (...args) => provider.original(...args) }),
  };
  return { host, close };
}

export function roomSeats(db) {
  return async (member) => {
    const key = { id: randomUUID(), proof: randomBytes(32).toString('base64url') };
    const claim = await voiceSeat(db, member.uid, {
      ...key,
      action: 'claim',
      bot: 'Team',
      model: 'Room',
      label: 'Team call',
    });
    required(claim.ok);
    return async () => required((await voiceSeat(db, member.uid, { ...key, action: 'release' })).ok);
  };
}
