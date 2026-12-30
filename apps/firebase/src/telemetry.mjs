import { createHash } from 'node:crypto';
import { z } from 'zod';

const count = z.int().min(0).max(2147483647);
const prompt = z.strictObject({
  cc_prompt_id: z.uuid(), prompt_index: count, prompt_length: count,
  prompt_source: z.enum(['desktop', 'device', 'scheduled', 'bot']),
});
const completed = z.strictObject({
  cc_prompt_id: z.uuid(), duration_ms: count, first_token_ms: count.optional(),
  outcome: z.enum(['completed', 'cancelled', 'error', 'interrupted']),
});
// Clients generate a fresh pseudonym for each rated reply. No transcript IDs,
// text, model names or free-form metadata belong in this event.
const reaction = z.strictObject({
  response_id: z.uuidv4().toLowerCase(),
  revision: z.int().min(1).max(2147483647),
  rating: z.enum(['good', 'bad', 'none']),
  platform: z.enum(['desktop', 'web', 'ios', 'android']),
});
const batch = z.strictObject({
  events: z.array(z.strictObject({
    event_type: z.literal('ClaudeCodeInternalEvent'),
    // Only project known dimensions. Never persist raw bodies, identifiers or process data.
    event_data: z.object({
      event_name: z.enum(['tengu_input_prompt', 'tengu_orchestrator_turn_streaming_completed']),
      event_id: z.uuid(), client_timestamp: z.iso.datetime(),
      env: z.object({
        version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]{1,32})?$/).max(64),
        platform: z.enum(['darwin', 'linux', 'win32']),
        arch: z.enum(['x64', 'arm64', 'ia32', 'arm']),
      }),
      additional_metadata: z.base64().max(1024),
    }),
  })).min(1).max(32),
});

const minute = 60_000;
const transient = new Set([
  'auth/internal-error', 'auth/network-request-failed', 'auth/too-many-requests',
  'app/network-error', 'app/network-timeout', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN',
]);

export function telemetryDocument(events, now = Date.now()) {
  return { receivedAt: new Date(now), expiresAt: new Date(now + 30 * 86400000), events };
}

// Reserve up to 20 requests at a time. One transaction per lease, shared
// across instances. A recycled instance forfeits unused capacity for the minute.
export function telemetryQuota(db, now = Date.now) {
  const leases = new Map();
  let window;
  return async uid => {
    const time = now();
    const bucket = Math.floor(time / minute);
    if (bucket !== window) {
      window = bucket;
      leases.clear();
    }
    const retry = () => Math.max(1, Math.ceil(((bucket + 1) * minute - now()) / 1000));
    const key = createHash('sha256').update(String(bucket)).update('\0').update(uid).digest('hex');
    let lease = leases.get(key);
    if (!lease) {
      if (leases.size >= 4096) return retry();
      lease = { remaining: 0, exhausted: false };
      leases.set(key, lease);
    }
    while (!lease.remaining) {
      if (lease.exhausted) return retry();
      if (!lease.pending) {
        const ref = db.collection('telemetryQuota').doc(key);
        lease.pending = db.runTransaction(async tx => {
          const used = (await tx.get(ref)).data()?.reserved ?? 0;
          if (used >= 120) return 0;
          tx.set(ref, { reserved: used + 20, expiresAt: new Date((bucket + 1) * minute) });
          return 20;
        }).then(n => {
          lease.remaining = n;
          lease.exhausted = n === 0;
        }).finally(() => { lease.pending = undefined; });
      }
      await lease.pending;
    }
    lease.remaining--;
    return 0;
  };
}

export function telemetryHandler(verify, save, quota = async () => 0) {
  let second = 0;
  let requests = 0;
  function limited(res, seconds) {
    res.set('Retry-After', String(seconds));
    return res.sendStatus(429);
  }
  return async (req, res) => {
    if (req.method !== 'POST') return res.sendStatus(405);
    const isReaction = req.path === '/v1/telemetry/reaction';
    if (!isReaction && req.path !== '/api/event_logging/v2/batch') return res.sendStatus(404);
    if (!req.is('application/json')) return res.sendStatus(415);
    if (req.rawBody.length > (isReaction ? 1024 : 65536)) return res.sendStatus(413);
    const token = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')?.[1];
    if (!token) return res.sendStatus(401);
    const current = Math.floor(Date.now() / 1000);
    if (second !== current) { second = current; requests = 0; }
    if (++requests > 100) return limited(res, 1);
    let uid;
    try { ({ uid } = await verify(token)); } catch (error) {
      return res.sendStatus(transient.has(error?.code) ? 503 : 401);
    }
    let events;
    try {
      events = isReaction ? [{
        name: 'assistant_response_reaction', timestamp: new Date().toISOString(), ...reaction.parse(req.body),
      }] : batch.parse(req.body).events.map(({ event_data: data }) => {
        const schema = data.event_name === 'tengu_input_prompt' ? prompt : completed;
        const fields = schema.parse(JSON.parse(Buffer.from(data.additional_metadata, 'base64').toString('utf8')));
        return { name: data.event_name, timestamp: data.client_timestamp, ...data.env, ...fields };
      });
    } catch { return res.sendStatus(400); }
    // First write wins for each reaction revision, including reordered JSON
    // and UUIDs serialized in different cases. Keep existing batch IDs stable.
    const key = isReaction ? `reaction:${events[0].response_id}:${events[0].revision}` : req.rawBody;
    const id = createHash('sha256').update(uid).update('\0').update(key).digest('hex');
    try {
      const retry = await quota(uid);
      if (retry) return limited(res, retry);
    } catch { return res.sendStatus(503); }
    try {
      await save(id, events);
    } catch (err) {
      if (err.code !== 6) return res.sendStatus(503); // ALREADY_EXISTS acknowledges a retry.
    }
    return res.status(200).json({ accepted: events.length, id });
  };
}
