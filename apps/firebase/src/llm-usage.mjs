import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { reportingProvider } from './usage-providers.mjs';
import { z } from 'zod';
import { presetOf, VaultError } from './llm-vault.mjs';

const DAY = 86_400_000;
const count = z.number().int().nonnegative().safe();
const label = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const window = z
  .object({
    usedPercent: z.number().min(0).max(100),
    resetsAt: count.max(8_640_000_000_000_000).nullable(),
    unit: z.literal('credits').optional(),
  })
  .strict()
  .nullable();
const limitReport = z
  .object({
    accounts: z
      .array(
        z
          .object({
            id: label,
            name: label,
            provider: label,
            state: z.enum(['ready', 'unavailable', 'disabled']),
            week: window,
            month: window,
            monthlyCredits: window.optional(),
          })
          .strict(),
      )
      .max(256),
    observedAt: count,
  })
  .strict();
const querySchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'gemini', 'vertex-gemini', 'openrouter']),
    managementCredential: z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[^\s\x00-\x1f\x7f]+$/u),
    expectedBinding: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
    apiKeyId: z.string().min(1).max(200).optional(),
    projectId: z.string().min(1).max(200).optional(),
  })
  .strict();

function providersOf(rows) {
  const groups = new Map();
  for (const row of rows) {
    const preset = presetOf(row.presetId);
    const official = preset && row.baseUrl?.replace(/\/+$/, '') === preset.baseUrl.replace(/\/+$/, '');
    const supported = reportingProvider(row.baseUrl, row.desktopType ?? row.protocol ?? preset?.protocol);
    const id =
      supported?.id ??
      (official && !reportingProvider(preset.baseUrl, preset.protocol) ? preset.id : 'custom/' + row.id);
    const group = groups.get(id) ?? {
      ...(supported ?? { id, name: official ? preset.label : row.label, reporting: null }),
      members: [],
    };
    group.members.push([row.id, row.generationId ?? row.createdAt ?? null, row.revision]);
    groups.set(id, group);
  }
  return [...groups.values()].map(({ members, ...provider }) => ({
    provider,
    binding: createHash('sha256').update(JSON.stringify(members.sort())).digest('hex'),
  }));
}

// A fixed, bundled executable uses the same pinned llm-client as Desktop. Credentials
// travel only on stdin. Never propagate native stderr, command input or provider bodies.
let activeReports = 0;
export async function sdkReport(
  query,
  signal,
  bin = fileURLToPath(new URL('../bin/provider-usage', import.meta.url)),
) {
  if (activeReports >= 3) throw new VaultError(429, 'USAGE_BUSY');
  activeReports++;
  try {
    return await new Promise((resolve, reject) => {
      const child = execFile(
        bin,
        [],
        { env: {}, timeout: 70_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, signal },
        (error, stdout) => {
          if (!error) {
            try {
              resolve(JSON.parse(stdout));
              return;
            } catch {
              /* Invalid helper output. */
            }
          }
          reject(new VaultError(503, 'USAGE_UNAVAILABLE'));
        },
      );
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(query));
    });
  } finally {
    activeReports--;
  }
}

export class LlmUsageStore {
  constructor(db, clock = Date.now, fetchReport = sdkReport) {
    this.db = db;
    this.clock = clock;
    this.fetchReport = fetchReport;
  }
  root(uid) {
    return this.db.collection('llmVault').doc(uid);
  }
  async sync(uid, body) {
    const parsed = limitReport.safeParse(body),
      now = this.clock();
    if (!parsed.success || parsed.data.observedAt > now + 60_000 || parsed.data.observedAt < now - DAY)
      throw new VaultError(400, 'INVALID_USAGE');
    const ref = this.root(uid).collection('usage').doc('authorizedAccounts');
    await this.db.runTransaction(async (tx) => {
      const saved = await tx.get(ref);
      if (saved.exists && saved.get('observedAt') > parsed.data.observedAt) return;
      tx.set(ref, parsed.data);
    });
    return { ok: true };
  }
  async read(uid, rows) {
    const root = this.root(uid),
      now = this.clock();
    const [limits, reports] = await Promise.all([
      root.collection('usage').doc('authorizedAccounts').get(),
      root.collection('usageReports').get(),
    ]);
    const cached = new Map(reports.docs.map((doc) => [doc.id, doc.data()]));
    const providers = providersOf(rows).map(({ provider, binding }) => {
      const saved = cached.get(provider.id);
      return { ...provider, binding, ...(saved?.binding === binding ? { history: saved.history } : {}) };
    });
    const saved = limits.data();
    const accounts =
      saved && saved.observedAt >= now - 30 * DAY
        ? saved.accounts.map((account) => ({ ...account, observedAt: saved.observedAt }))
        : [];
    return { providers, accounts, observedAt: now };
  }
  async query(uid, body, vault, signal) {
    const parsed = querySchema.safeParse(body);
    if (!parsed.success) throw new VaultError(400, 'INVALID_USAGE');
    const { expectedBinding, ...query } = parsed.data;
    const find = async () =>
      providersOf(await vault.list(uid, undefined, { usageOnly: true })).find(
        ({ provider }) => provider.id === query.provider && provider.reporting,
      );
    const group = await find();
    if (!group) throw new VaultError(404, 'PROVIDER_NOT_FOUND');
    if (expectedBinding !== undefined && expectedBinding !== group.binding)
      throw new VaultError(409, 'PROVIDER_CHANGED');
    const ref = this.root(uid).collection('usageReports').doc(query.provider);
    const requestId = randomUUID();
    // Reserve the provider before network I/O. All function instances agree on
    // the order even when two provider responses carry the same timestamp.
    await ref.set({ pending: requestId }, { merge: true });
    const history = await this.fetchReport(query, signal);
    if (history.state === 'available') {
      await this.db.runTransaction(async (tx) => {
        const saved = (await tx.get(ref)).data();
        if (saved?.pending !== requestId) throw new VaultError(409, 'USAGE_SUPERSEDED');
        const current = providersOf(await vault.list(uid, tx, { usageOnly: true })).find(
          ({ provider }) => provider.id === query.provider,
        );
        if (current?.binding !== group.binding) throw new VaultError(409, 'PROVIDER_CHANGED');
        tx.set(ref, { binding: group.binding, history });
      });
    }
    return history;
  }
}
