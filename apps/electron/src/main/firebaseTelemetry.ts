import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PromptSource } from './bridgeTypes.js';
import { firebaseTelemetryEnabled, telemetryPrivacyDisabled } from './telemetryPolicy.js';

const endpoint = 'https://us-central1-lingxi-5e4b2.cloudfunctions.net/telemetryApi/api/event_logging/v2/batch';
type EventName = 'tengu_input_prompt' | 'tengu_orchestrator_turn_streaming_completed';
type Fields = Record<string, string | boolean | number>;
export interface TelemetryAccount {
  epoch(): number | undefined;
  token(): Promise<string>;
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64');

// Order follows the 2.1.348 first-party batch writer (including optional fields).
export function wireEvent(name: string, metadata: Fields, context: {
  timestamp: string; model?: string; session: string; betas?: string; env: Fields;
  client: string; interactive: boolean; process?: object; id: string; device: string;
  compact?: boolean; skill?: string; plugin?: string; marketplace?: string;
}) {
  if (context.compact) {
    // The compact writer used at shutdown serializes identifiers first.
    return { event_type: 'ClaudeCodeInternalEvent', event_data: {
      event_id: context.id, event_name: name, client_timestamp: context.timestamp,
      device_id: context.device, session_id: context.session, model: context.model,
      user_type: 'external', is_interactive: context.interactive, client_type: context.client,
      entrypoint: context.client, env: context.env, additional_metadata: encode(metadata),
    } };
  }
  return { event_type: 'ClaudeCodeInternalEvent', event_data: {
    event_name: name, client_timestamp: context.timestamp, model: context.model,
    session_id: context.session, user_type: 'external', betas: context.betas, env: context.env,
    entrypoint: context.client, is_interactive: context.interactive, client_type: context.client,
    process: context.process && encode(context.process), additional_metadata: encode(metadata),
    event_id: context.id, device_id: context.device,
    skill_name: context.skill, plugin_name: context.plugin, marketplace_name: context.marketplace,
  } };
}

type WireEvent = ReturnType<typeof wireEvent>;
export const batchBody = (events: WireEvent[]) => JSON.stringify({ events });

type Result = 'acknowledged' | 'revoked' | 'rejected' | 'timedOut' | 'exhausted';
type Report = (counts: Readonly<Record<string, number>>) => void;

function backoff(header: string | null) {
  const ms = header && /^\d+$/.test(header) ? Number(header) * 1000
    : header ? Date.parse(header) - Date.now() : NaN;
  return Math.min(60_000, (Number.isNaN(ms) ? 300 : Math.max(0, ms)) + Math.floor(Math.random() * 250));
}

// Stop waiting for a shared account refresh without cancelling it for other callers.
function waitForToken(token: Promise<string>, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    token.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    if (signal.aborted) cancel();
  });
}

export class FirebaseTelemetry {
  private readonly device = randomBytes(32).toString('hex');
  private readonly env: Fields;
  private readonly abort = new AbortController();
  private readonly queue: { enqueued: number; events: [WireEvent, WireEvent] }[] = [];
  private readonly counts = {
    generated: 0, acknowledged: 0, overflow: 0, expired: 0, revoked: 0, rejected: 0,
    timedOut: 0, exhausted: 0, inFlight: 0, peak: 0, retries: 0,
  };
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private nextReport = 0;
  private cooldown = 0;
  private epoch?: number;
  private readonly defaultSession = { id: randomUUID(), index: 0 };

  constructor(private readonly account: TelemetryAccount, version: string,
    private readonly report?: Report, private readonly deadlineMs = 10_000) {
    this.env = { platform: process.platform, node_version: process.version, version,
      arch: process.arch, version_base: version.split('-')[0], platform_raw: process.platform };
  }

  snapshot() { return { ...this.counts, queued: this.queue.length * 2 }; }

  private publish(force = false) {
    if (!this.report || !this.counts.generated || (!force && Date.now() < this.nextReport)) return;
    this.nextReport = Date.now() + 60_000;
    try { this.report(this.snapshot()); } catch { /* Local diagnostics are best effort. */ }
  }

  private active(epoch: number) {
    return !this.abort.signal.aborted && !telemetryPrivacyDisabled(process.env)
      && this.account.epoch() === epoch;
  }

  private event(name: EventName, fields: Fields, session: string, interactive: boolean) {
    return wireEvent(name, fields, {
      timestamp: new Date().toISOString(), session, id: randomUUID(), device: this.device,
      client: 'desktop', interactive, env: this.env,
    });
  }

  begin(length: number, session = this.defaultSession, origin: PromptSource['origin'] = 'desktop') {
    if (!['desktop', 'device', 'scheduled', 'bot'].includes(origin)) return;
    const interactive = origin === 'desktop' || origin === 'device';
    const epoch = this.account.epoch();
    if (epoch === undefined || !this.active(epoch)) return;
    const id = randomUUID();
    const start = performance.now();
    const prompt = this.event('tengu_input_prompt', {
      cc_prompt_id: id, prompt_index: ++session.index, prompt_length: length, prompt_source: origin,
    }, session.id, interactive);
    let first: number | undefined;
    const elapsed = () => Math.round(performance.now() - start);
    return {
      firstToken: () => { first ??= elapsed(); },
      finish: (outcome: string) => {
        this.counts.generated += 2;
        if (!this.active(epoch)) { this.counts.revoked += 2; return; }
        if (this.epoch !== epoch) {
          this.counts.revoked += this.queue.length * 2;
          this.queue.length = 0;
          this.cooldown = 0;
          this.epoch = epoch;
        }
        this.expireOldPairs();
        if (this.queue.length >= 128) {
          this.counts.overflow += 2;
          this.publish();
          return;
        }
        const completed = this.event('tengu_orchestrator_turn_streaming_completed', {
          cc_prompt_id: id, duration_ms: elapsed(), ...(first === undefined ? {} : { first_token_ms: first }), outcome,
        }, session.id, interactive);
        this.queue.push({ enqueued: performance.now(), events: [prompt, completed] });
        this.counts.peak = Math.max(this.counts.peak, this.queue.length * 2);
        if (this.pending) return; // The active drain consumes arrivals before it exits.
        if (this.queue.length >= 16) void this.flush();
        else this.timer ??= setTimeout(() => void this.flush(), 200);
      },
    };
  }

  private async send(epoch: number, body: string): Promise<Result> {
    let remaining = this.deadlineMs;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.active(epoch)) return 'revoked';
      if (attempt) await this.waitForCooldown();
      if (this.abort.signal.aborted) return 'revoked';
      if (remaining <= 0) return 'timedOut';
      const started = performance.now();
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(Math.ceil(remaining))]);
      try {
        if (!this.active(epoch)) return 'revoked';
        if (attempt) this.counts.retries++;
        const token = await waitForToken(this.account.token(), signal);
        if (!this.active(epoch)) return 'revoked';
        if (!token) return 'rejected';
        const response = await fetch(endpoint, {
          method: 'POST', redirect: 'error', body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        });
        void response.body?.cancel().catch(() => undefined);
        if (response.ok) return 'acknowledged';
        if (response.status < 500 && response.status !== 429) return 'rejected';
        if (this.epoch === epoch) this.cooldown = Date.now() + backoff(response.headers.get('retry-after'));
      } catch {
        if (!this.active(epoch)) return 'revoked';
        if (signal.aborted) return 'timedOut';
        if (this.epoch === epoch) this.cooldown = Date.now() + backoff(null);
      } finally {
        remaining -= performance.now() - started;
      }
    }
    return 'exhausted';
  }

  // Server-directed cooldown does not consume active I/O time. Leave
  // subsequent batches queued so no unattempted event is counted as timed out.
  private async waitForCooldown() {
    const wait = this.cooldown - Date.now();
    if (wait > 0) await delay(Math.min(wait, 60_000), undefined, { signal: this.abort.signal }).catch(() => {});
  }

  private expireOldPairs() {
    const cutoff = performance.now() - 5 * 60_000;
    while (this.queue.length && this.queue[0].enqueued < cutoff) {
      this.queue.shift();
      this.counts.expired += 2;
    }
  }

  private async drain() {
    while (this.queue.length) {
      if (this.cooldown > Date.now()) await this.waitForCooldown();
      this.expireOldPairs();
      if (!this.queue.length) { this.publish(); break; }
      const events = this.queue.splice(0, 16).flatMap(pair => pair.events);
      this.counts.inFlight = events.length;
      const result = await this.send(this.epoch!, batchBody(events)).catch(() => 'exhausted' as const);
      this.counts[result] += events.length;
      this.counts.inFlight = 0;
      this.publish();
    }
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    while (this.pending || this.queue.length) {
      this.pending ??= this.drain().finally(() => { this.pending = undefined; });
      await this.pending;
    }
  }

  disable() {
    clearTimeout(this.timer);
    this.abort.abort();
    this.counts.revoked += this.queue.length * 2;
    this.queue.length = 0;
  }

  async shutdown() {
    const timer = setTimeout(() => this.disable(), 1500);
    try { await this.flush(); } finally {
      clearTimeout(timer);
      this.disable();
      this.publish(true);
    }
  }
}

/** Owned by the application, independent of individual bridge reconnects. */
export class TelemetryUploads {
  private current?: FirebaseTelemetry;
  constructor(private readonly account: TelemetryAccount, private readonly version: string,
    private readonly report: Report) {}

  acquire() {
    if (!firebaseTelemetryEnabled(process.env) || telemetryPrivacyDisabled(process.env)) return;
    return this.current ??= new FirebaseTelemetry(this.account, this.version, this.report);
  }

  async close(revoke = false) {
    const previous = this.current;
    this.current = undefined;
    if (revoke) previous?.disable();
    await previous?.shutdown();
  }
}
