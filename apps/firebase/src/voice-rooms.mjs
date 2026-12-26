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

// The database handle fixes the backend's credential scope. Only the team
// directory is common. Each conversation keeps its own channel grants, presence,
// provider subscriptions, policy comparison and admission decisions.
const directories = new WeakMap();
function teamDirectory(db, team, listener) {
  let teams = directories.get(db);
  if (!teams) directories.set(db, (teams = new Map()));
  let feed = teams.get(team.path);
  if (!feed) {
    const members = new Map(),
      bots = new Map(),
      labels = new Map(),
      grants = new Map(),
      deployments = new Map();
    const listeners = new Set(),
      stops = [];
    const directory = {
      members,
      bots,
      labels,
      grants,
      deployments,
      listeners,
      active: false,
      closed: false,
      close() {
        if (directory.closed) return;
        directory.closed = true;
        if (teams.get(team.path) === directory) teams.delete(team.path);
        for (const stop of stops) stop();
      },
    };
    feed = directory;
    teams.set(team.path, feed);
    const update = (kind, snapshot) => {
      const ids = new Set();
      if (kind === 'team') {
        directory.active = snapshot.data()?.state === 'active';
        return ids;
      }
      for (const { type, doc } of snapshot.docChanges()) {
        const id = doc.id;
        ids.add(id);
        if (kind === 'sharedBots') {
          if (type === 'removed') {
            bots.delete(id);
            labels.delete(id);
            grants.delete(id);
          } else {
            const row = doc.data();
            bots.set(id, row.identity);
            grants.set(id, row.grants);
            labels.set(id, { name: row.name, description: row.description ?? '' });
          }
        } else {
          const rows = kind === 'members' ? members : deployments;
          if (type === 'removed') rows.delete(id);
          else rows.set(id, doc.data());
        }
      }
      return ids;
    };
    // All joiners share the initial snapshots, including concurrent opens.
    directory.ready = Promise.all(
      ['team', 'members', 'sharedBots', 'deployments'].map(
        (kind) =>
          new Promise((resolve, reject) => {
            const fail = () => {
              if (directory.closed) return;
              directory.close();
              reject(Error('CALL_ACCESS_LOST'));
              for (const room of [...listeners]) room.fail();
            };
            try {
              const ref = kind === 'team' ? team : team.collection(kind);
              const stop = ref.onSnapshot((snapshot) => {
                if (directory.closed) return;
                try {
                  const ids = update(kind, snapshot);
                  if (kind === 'team' || ids.size) {
                    for (const room of [...listeners]) room.update(kind, ids);
                  }
                  resolve();
                } catch {
                  fail();
                }
              }, fail);
              if (directory.closed) stop();
              else stops.push(stop);
            } catch {
              fail();
            }
          }),
      ),
    );
  }
  feed.listeners.add(listener);
  return {
    directory: feed,
    release() {
      feed.listeners.delete(listener);
      if (!feed.listeners.size) feed.close();
    },
  };
}

/** Materialize only admission data. A lost policy listener ends the call. */
export async function watchRoomAuthority(db, scope, provider, changed, lost, candidate) {
  const { team, chat } = refs(db, scope);
  let conversation,
    stopped = false,
    initialized = false,
    revision = 0,
    rejectOpening;
  const openingFailure = new Promise((_, reject) => {
    rejectOpening = reject;
  });
  const stops = [];
  const close = () => {
    if (stopped) return;
    stopped = true;
    for (const off of stops) off();
  };
  const fail = () => {
    if (stopped) return;
    close();
    if (initialized) lost();
    else rejectOpening(Error('CALL_ACCESS_LOST'));
  };
  const relevant = (kind, ids) =>
    kind === 'team' ||
    conversation?.participants?.some((key) => {
      if (key.startsWith('user:')) return kind === 'members' && ids.has(key.slice(5));
      if (!key.startsWith('shared_bot:')) return false;
      const id = key.slice('shared_bot:'.length);
      if (kind === 'sharedBots') return ids.has(id);
      const bot = bots.get(id);
      return ids.has(kind === 'members' ? bot?.maintainer?.uid : bot?.activeDeploymentId);
    });
  const { directory, release } = teamDirectory(db, team, {
    fail,
    update(kind, ids) {
      if (stopped) return;
      try {
        if (!relevant(kind, ids)) return;
        if (!initialized) {
          revision++;
          return;
        }
        if (kind === 'deployments' || kind === 'sharedBots') void refreshPresence().catch(fail);
        checkPolicy();
      } catch {
        fail();
      }
    },
  });
  stops.push(release);
  const { members, bots, labels, grants, deployments } = directory;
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
                reject(Error('CALL_ACCESS_LOST'));
                fail();
              }
            },
            () => {
              reject(Error('CALL_ACCESS_LOST'));
              fail();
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
      directory.active,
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
    const chatReady = new Promise((resolve) => {
      const off = chat.onSnapshot((snapshot) => {
        if (stopped) return;
        try {
          conversation = snapshot.data();
          revision++;
          if (initialized) {
            void refreshPresence().catch(fail);
            checkPolicy();
          }
          resolve();
        } catch {
          fail();
        }
      }, fail);
      if (stopped) off();
      else stops.push(off);
    });
    await Promise.race([Promise.all([directory.ready, chatReady]), openingFailure]);
    // A publication can change while its previous host's initial lease loads.
    // Reconcile the latest directory before allowing the first admission.
    let seen;
    do {
      if (stopped || directory.closed) throw Error('CALL_ACCESS_LOST');
      seen = revision;
      checkPolicy();
      await Promise.race([refreshPresence(), openingFailure]);
    } while (seen !== revision);
    if (stopped) throw Error('CALL_ACCESS_LOST');
    initialized = true;
    // The registry notifies the whole team. Only this channel's exact
    // publication epochs can interrupt a pending room approval.
    const off = provider.subscribe(checkPolicy, fail);
    if (stopped) {
      off();
      throw Error('CALL_ACCESS_LOST');
    }
    stops.push(off);
  } catch (e) {
    close();
    throw e;
  }
  const reader = (uid) => members.get(uid);
  const participant = (uid) =>
    !stopped &&
    directory.active &&
    !!reader(uid) &&
    readerIn(conversation, uid) &&
    maySpeak(conversation, 'user:' + uid);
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
  async function authorize(botIds, who, signal, audience, reserve) {
    const denied = new Set();
    if (
      signal.aborted ||
      !host.current(who) ||
      !audience.some((m) => m.uid === who.uid) ||
      audience.some((m) => !host.current(m))
    )
      return denied;
    const day = new Date().toISOString().slice(0, 10);
    const expectedChannel = hash(channelPolicy(conversation));
    const docs = new Map();
    const include = (ref) => {
      docs.set(ref.path, ref);
      return ref.path;
    };
    include(team);
    include(chat);
    const member = (uid) => include(team.collection('members').doc(uid));
    const listeners = audience.map((m) => ({ who: m, path: member(m.uid) }));
    const proposals = [];
    for (const bot of new Set(botIds)) {
      if (!canUse(who.uid, bot) || audience.some((m) => !canUse(m.uid, bot))) continue;
      const target = host.destination(bot);
      if (!target) continue;
      const saved = bots.get(bot);
      proposals.push({
        bot,
        saved,
        target,
        expectedDeployment: hash(deploymentPolicy(currentDeployment(bot))),
        expectedGrants: hash(grants.get(bot)),
        maintainer: member(saved.maintainer.uid),
        publication: include(team.collection('sharedBots').doc(bot)),
        deployment: include(team.collection('deployments').doc(saved.activeDeploymentId)),
        // The daily counter is shared with unasked text replies.
        counter: include(team.collection('requestQuotas').doc(hash([day, 'auto', bot]))),
      });
    }
    if (!proposals.length || (reserve && proposals.length !== 1)) return denied;
    const admitted = await db.runTransaction(
      async (tx) => {
        const snapshots = await tx.getAll(...docs.values());
        const rows = new Map(snapshots.map((snap) => [snap.ref.path, snap.data()]));
        const channel = rows.get(chat.path);
        if (
          signal.aborted ||
          rows.get(team.path)?.state !== 'active' ||
          hash(channelPolicy(channel)) !== expectedChannel ||
          listeners.some(({ who, path }) => !allowed(who, rows.get(path), channel))
        )
          return [];
        const checked = [];
        for (const proposal of proposals) {
          const { bot, saved, expectedDeployment, expectedGrants, maintainer, publication, deployment, counter } =
            proposal;
          const row = rows.get(publication),
            current = rows.get(deployment);
          const limit = row?.autoReply?.daily,
            used = rows.get(counter)?.used ?? 0;
          if (
            !row?.identity ||
            !Array.isArray(row.grants) ||
            hash(row.identity) !== hash(saved) ||
            hash(row.grants) !== expectedGrants ||
            rows.get(maintainer)?.generation !== saved.maintainer.generation ||
            !maySpeak(channel, 'shared_bot:' + bot) ||
            !readerIn(channel, saved.maintainer.uid) ||
            !channel?.autoReply?.targets?.includes(bot) ||
            !current?.enabled ||
            !current.ready ||
            hash(deploymentPolicy(current)) !== expectedDeployment ||
            current.onlineUntil <= Date.now() ||
            current.owner?.uid !== saved.maintainer.uid ||
            current.owner.generation !== saved.maintainer.generation ||
            current.sharedBotId !== bot ||
            current.revision !== saved.revision ||
            !current.hostSession ||
            !Number.isSafeInteger(limit) ||
            !Number.isSafeInteger(used) ||
            used < 0 ||
            used >= limit
          )
            continue;
          checked.push({ proposal, current, limit, used });
        }
        // hostGates deduplicates lease paths while preserving candidate order.
        const hosts = await hostGates(
          tx,
          db,
          checked.map(({ current }) => current),
          Date.now(),
        );
        if (signal.aborted) return [];
        const approved = [];
        for (const [i, { proposal, current, limit, used }] of checked.entries()) {
          if (!hosts[i] || current.onlineUntil <= Date.now()) continue;
          if (reserve) tx.set(docs.get(proposal.counter), { day, used: used + 1, limit });
          approved.push(proposal);
        }
        return approved;
      },
      { readOnly: !reserve },
    );
    if (signal.aborted || !host.current(who) || hash(channelPolicy(conversation)) !== expectedChannel) return denied;
    const result = new Set();
    for (const { bot, saved, target, expectedGrants, expectedDeployment } of admitted) {
      if (
        target === host.destination(bot) &&
        canUse(who.uid, bot) &&
        audience.every((m) => host.current(m) && canUse(m.uid, bot)) &&
        hash(bots.get(bot)) === hash(saved) &&
        hash(grants.get(bot)) === expectedGrants &&
        hash(deploymentPolicy(currentDeployment(bot))) === expectedDeployment
      )
        result.add(bot);
    }
    return result;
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
    mayBid: async (bot, speaker, signal, audience) =>
      (await authorize([bot], speaker, signal, audience, false)).has(bot),
    mayBidMany: (ids, speaker, signal, audience) => authorize(ids, speaker, signal, audience, false),
    mentionsPerson: (text) => [...members.values()].some((m) => m.displayName && text.includes('@' + m.displayName)),
    transcribe: (...args) => provider.transcribe(...args),
    async permit(bot, who, id, hold, signal, audience) {
      return (
        (await authorize([bot], who, signal, audience, true)).has(bot) && provider.permit(bot, who, id, hold, signal)
      );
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
