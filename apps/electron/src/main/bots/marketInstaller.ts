import { mkdirSync, promises as fs, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type {
  BotMarketOrigin,
  BotPackageManifest,
} from '../../shared/botMarket.js';
import { MarketApiClient, durableWrite } from '../local-apps/marketClient.js';
import {
  MarketInstallGuard,
  marketApplicationId,
} from '../local-apps/marketLinkInstaller.js';
import { canonical, sha256 } from '../local-apps/sourcePackage.js';
import {
  checkedBotRelease,
  downloadBotRelease,
  installedDescription,
} from './marketRelease.js';
import type { BotCreateInput, BotRecord, BotStore } from './store.js';

export interface BotInstallOptions {
  commitCreation?(commit: () => BotRecord): Promise<BotRecord>;
  createBot(
    input: BotCreateInput,
    origin: BotMarketOrigin,
    prepare: (record: BotRecord) => void,
  ): BotRecord;
  store: BotStore;
  api: MarketApiClient;
  accountId(): string | undefined;
  confirm(manifest: BotPackageManifest): Promise<boolean>;
  changed(): void;
  assertAvailable(): void;
}

async function installationClaim(directory: string, receiptId: string): Promise<string> {
  const path = join(directory, `claim-${sha256(Buffer.from(receiptId))}`);
  const read = async () => {
    const value = await fs.readFile(path, 'utf8');
    if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error('Invalid Bot handoff claim');
    return value;
  };
  try { return await read(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const value = randomBytes(32).toString('hex'), pending = `${path}-${value}.tmp`;
  await durableWrite(pending, value);
  try {
    try { await fs.link(pending, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (process.platform !== 'win32') {
      const handle = await fs.open(directory, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    }
    return await read();
  } finally {
    await fs.rm(pending, { force: true });
  }
}

async function savedInstall(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Bot installation record');
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Downloaded Bot bytes only enter this installer. Local App backend import is never invoked. */
export class BotMarketInstaller {
  private readonly guard = new MarketInstallGuard<BotRecord | null>();
  constructor(private readonly options: BotInstallOptions) {}
  install(
    listingValue: unknown,
    versionValue?: unknown,
    copyValue?: unknown,
    intentValue?: unknown,
  ): Promise<BotRecord | null> {
    const listingId = marketApplicationId(listingValue),
      versionId =
        versionValue === undefined
          ? undefined
          : marketApplicationId(versionValue);
    const copyIntent =
      copyValue === undefined ? '' : marketApplicationId(copyValue);
    const receiptId =
      intentValue === undefined ? undefined : marketApplicationId(intentValue);
    const account = this.options.accountId();
    if (!account) throw new Error('Sign in to download a Bot');
    this.options.assertAvailable();
    return this.guard.run(
      canonical([account, listingId, versionId, copyIntent, receiptId]),
      () => this.perform(account, listingId, versionId, copyIntent, receiptId),
    );
  }
  private async perform(
    accountId: string,
    listingId: string,
    versionId: string | undefined,
    copyIntent: string,
    receiptId?: string,
  ): Promise<BotRecord | null> {
    const { store, api } = this.options;
    const checkAccount = () => {
      if (this.options.accountId() !== accountId)
        throw new Error('Account changed during Bot installation');
    };
    const request = async <T>(path: string) => {
      checkAccount();
      const result = await api.request<T>(path, undefined, true);
      checkAccount();
      return result;
    };
    const handoff = receiptId
      ? await request<{
          listingId: string;
          versionId: string;
          releaseDigest: string;
          status: string;
          instanceId: string | null;
        }>(`bot-install-intents/${receiptId}`)
      : undefined;
    if (handoff) {
      if (
        handoff.listingId !== listingId ||
        (versionId !== undefined && handoff.versionId !== versionId)
      )
        throw new Error('Bot handoff does not match this release');
      if (handoff.status === 'replaced')
        throw new Error('This Bot handoff was restarted. Open the new Desktop link from the Market.');
      if (handoff.status === 'expired')
        throw new Error('This Bot handoff expired. Generate a new Desktop install link from the Market.');
      versionId = marketApplicationId(handoff.versionId);
    }
    if (!versionId) {
      const versions = await request<{ id: string }[]>(
        `bots/${listingId}/versions?limit=1`,
      );
      versionId = versions[0]?.id;
    }
    if (!versionId) throw new Error('This Bot has no downloadable release');
    marketApplicationId(versionId);
    const selection = { market: api.base.href, accountId, listingId, releaseId: versionId, copyIntent };
    const intent = sha256(
      Buffer.from(
        canonical([api.base.href, accountId, listingId, versionId, copyIntent]),
      ),
    );
    const directory = join(store.locations.userData, 'bot-market-installs', intent);
    const intentPath = join(directory, 'intent.json');
    const receiptPath = receiptId && join(directory, `receipt-${sha256(Buffer.from(receiptId))}.json`);
    const claim = async (releaseDigest: string) => {
      if (!receiptId) return undefined;
      const claimId = await installationClaim(directory, receiptId);
      checkAccount();
      const result = await api.request<{ status: string; instanceId: string | null }>(
        `bot-install-intents/${receiptId}/claim`, { claimId, releaseDigest }, true, 'POST',
        { 'Idempotency-Key': sha256(Buffer.from(`bot-claim:${receiptId}:${claimId}`)) },
      );
      checkAccount();
      return { claimId, ...result };
    };
    const start = async (reservation: Awaited<ReturnType<typeof claim>>, releaseDigest: string) => {
      if (!receiptId || !reservation || reservation.status === 'installed') return reservation;
      checkAccount();
      const result = await api.request<{ status: string; instanceId: string | null }>(
        `bot-install-intents/${receiptId}/start`, { claimId: reservation.claimId, releaseDigest }, true, 'POST',
      );
      checkAccount();
      if (result.status !== 'committing' && result.status !== 'installed')
        throw new Error('This Bot handoff has no Desktop commit authorization');
      return { claimId: reservation.claimId, ...result };
    };
    const acknowledge = async (record: BotRecord, claimId?: string, releaseDigest = record.marketOrigin?.digest) => {
      if (!receiptId || !receiptPath || !claimId) return record;
      if (!releaseDigest || handoff?.releaseDigest !== releaseDigest) throw new Error('Bot handoff release digest changed');
      checkAccount();
      await durableWrite(receiptPath, JSON.stringify({ instanceId: record.bot_id, releaseDigest }));
      checkAccount();
      await api.request(`bot-install-intents/${receiptId}/complete`,
        { claimId, instanceId: record.bot_id, releaseDigest }, true, 'POST', {
          'Idempotency-Key': sha256(Buffer.from(`bot-install:${receiptId}:${record.bot_id}:${releaseDigest}`)),
        });
      checkAccount();
      return record;
    };
    const installedInstance = (instanceId: string | null) => {
      const installed = store.list().find(bot => bot.bot_id === instanceId);
      const origin = installed?.marketOrigin;
      if (installed && origin?.market === selection.market && origin.accountId === accountId && origin.listingId === listingId) return installed;
      throw new Error('This Bot handoff was completed on another Desktop');
    };
    if (handoff?.status === 'installed') return installedInstance(handoff.instanceId);
    if (handoff?.status === 'committing' && receiptPath) {
      const completion = await savedInstall(receiptPath);
      const prepared = completion ? undefined : await savedInstall(intentPath);
      let existing: BotRecord | undefined;
      if (completion) {
        if (typeof completion.instanceId !== 'string' || completion.releaseDigest !== handoff.releaseDigest)
          throw new Error('Invalid Bot handoff completion');
        existing = installedInstance(completion.instanceId);
      } else if (prepared?.requestId === intent && prepared.digest === handoff.releaseDigest
        && (prepared.stage === 'verified' || prepared.stage === 'awaiting_bindings')) {
        // The local Bot may already be installed even if the process stopped
        // before writing the receipt. Upgrades retain its original install identity.
        existing = typeof prepared.instanceId === 'string'
          ? installedInstance(prepared.instanceId)
          : store.list().find(bot => bot.marketOrigin?.installIntent === intent);
      }
      if (existing) {
        if (existing.marketOrigin?.copyIntent !== copyIntent) throw new Error('Bot handoff does not match this copy');
        const reserved = await claim(handoff.releaseDigest);
        if (reserved?.status === 'installed') return installedInstance(reserved.instanceId);
        if (reserved?.status !== 'committing') throw new Error('This Bot handoff has no Desktop commit authorization');
        return acknowledge(existing, reserved.claimId, handoff.releaseDigest);
      }
    }
    const prior = store.findMarketInstall(selection);
    if (prior) {
      const digest = prior.marketOrigin!.digest;
      if (handoff && handoff.releaseDigest !== digest) throw new Error('Bot handoff release digest changed');
      const reserved = await claim(digest);
      // A Bot already on disk can finish an uncertain handoff using its
      // original claim even when the user moved on to a replacement link.
      const started = reserved?.status === 'committing' ? reserved : await start(reserved, digest);
      if (started?.status === 'installed') return installedInstance(started.instanceId);
      return acknowledge(prior, started?.claimId);
    }
    const checked = await checkedBotRelease(request, listingId, versionId);
    const { manifest, digest } = checked;
    if (handoff && handoff.releaseDigest !== digest)
      throw new Error('Bot handoff release digest changed');
    if (!(await this.options.confirm(manifest))) return null;
    checkAccount();
    await durableWrite(
      intentPath,
      JSON.stringify({
        schema: 1,
        requestId: intent,
        accountId,
        listingId,
        releaseId: versionId,
        digest,
        stage: 'downloading',
      }),
    );
    const { content, skills } = await downloadBotRelease(api, checked);
    const reserved = await claim(digest);
    checkAccount();
    if (reserved?.status === 'installed') return installedInstance(reserved.instanceId);
    await durableWrite(
      intentPath,
      JSON.stringify({
        schema: 1,
        requestId: intent,
        accountId,
        listingId,
        releaseId: versionId,
        digest,
        stage: 'verified',
      }),
    );
    const started = await start(reserved, digest);
    checkAccount();
    if (started?.status === 'installed') return installedInstance(started.instanceId);
    const origin: BotMarketOrigin = { ...selection, digest, installIntent: intent };
    // Different handoff receipts can verify the same persisted install identity in parallel.
    // Recheck after the last await, then keep lookup + creation synchronous. Each caller
    // still completes its own receipt below, including when another caller created the Bot.
    const commit = () => {
      checkAccount();
      const committed = store.findMarketInstall(selection);
      if (committed && committed.marketOrigin?.digest !== digest) throw new Error('Bot release digest changed');
      const record =
        committed ??
        this.options.createBot(
          {
            name: manifest.name,
            description: installedDescription(manifest.version),
            persona: content.get(manifest.entry)!,
          },
          origin,
          (draft) => {
            for (const skill of skills) {
              const dir = join(
                store.homeDir(draft.bot_id),
                'skills',
                skill.name,
              );
              mkdirSync(dir, { recursive: true, mode: 0o700 });
              writeFileSync(join(dir, 'SKILL.md'), skill.text, {
                flag: 'wx',
                mode: 0o600,
              });
            }
            writeFileSync(
              join(store.botDir(draft.bot_id), 'market-package.json'),
              canonical(manifest),
              { flag: 'wx', mode: 0o600 },
            );
          },
        );
      if (!committed) this.options.changed();
      return record;
    };
    const record = this.options.commitCreation ? await this.options.commitCreation(commit) : commit();
    checkAccount();
    await durableWrite(
      intentPath,
      JSON.stringify({
        schema: 1,
        requestId: intent,
        accountId,
        listingId,
        releaseId: versionId,
        digest,
        stage: 'awaiting_bindings',
        instanceId: record.bot_id,
      }),
    );
    return await acknowledge(record, started?.claimId);
  }
}
