import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DECISION_MODEL_ID, decisionPresets, parseDecisionConfiguration, parseDecisionModelBinding, type DecisionCommand, type DecisionConfiguration, type DecisionInput, type DecisionModelBinding, type DecisionMutation, type DecisionResult, type DecisionSnapshot } from '../shared/decision.js';
import { decisionModelChoices, resolveDecisionModel } from '../shared/decisionModels.js';
import type { ProviderAccountSnapshot } from '../shared/providerAccounts.js';
import type { DecisionCredentials } from './decisionCredentials.js';
import type { DesktopProviderAccounts } from './provider-accounts.js';
import { resolveServerBin } from './bridgeDiscovery.js';
import { buildBridgeEnvironment } from './host-utils.js';

type StoredProvider = { id: string; configuration: DecisionConfiguration; credentialRef?: string };
type Stored = Omit<DecisionSnapshot, 'providers'> & { providers: StoredProvider[] };
const maxProviders = 32;
const maxSettingsBytes = 512 * 1024;

// Older Desktop and remote clients save a reference to the global OpenAI account
// inside a dedicated service. Give it the same policy checks as a new selection.
function savedBinding(settings: Stored, id: string | null, provider?: StoredProvider): DecisionModelBinding | undefined {
  if (id === DECISION_MODEL_ID) return settings.modelBinding;
  const config = provider?.configuration;
  if (config?.source === 'openai' && config.accountId) {
    return { profileId: 'openai', accountId: config.accountId, model: config.model };
  }
}

function parseStoredProvider(id: unknown, configuration: unknown, credentialRef: unknown): StoredProvider {
  if (typeof id !== 'string' || id === DECISION_MODEL_ID || !/^[a-z0-9-]{1,64}$/.test(id) ||
      (credentialRef !== undefined && (typeof credentialRef !== 'string' || !/^decision\.[a-f0-9]{48}$/.test(credentialRef)))) {
    throw new Error('Invalid Decision settings');
  }
  return { id, configuration: parseDecisionConfiguration(configuration), credentialRef };
}
export class DecisionHost {
  private readonly path: string;
  private busy = false;
  private providerGeneration = 0;
  private discovery?: Promise<boolean>;
  private readonly configurationListeners = new Set<() => void>();
  private readonly operations = new Map<string, { owner: number | string; abort: AbortController }>();
  constructor(private readonly options: { userData: string; isPackaged: boolean; resourcesPath: string; broker?: DecisionCredentials;
    consent?: import('./desktopSafety.js').DesktopConsent;
    directory?: Pick<DesktopProviderAccounts, 'snapshot' | 'launchApiKeyAccount'>;
    providerSettings(): Promise<Record<string, unknown>>;
    changed(snapshot: DecisionSnapshot): void;
    execute?: (envelope: unknown, signal: AbortSignal) => Promise<DecisionResult> }) {
    this.path = join(options.userData, 'decision.json');
  }
  private read(): Stored {
    try {
      const bytes = readFileSync(this.path);
      if (bytes.length > maxSettingsBytes) throw new Error('Decision settings are too large');
      const value = JSON.parse(bytes.toString('utf8'));
      if (typeof value?.revision !== 'string' || !value.revision) throw new Error('Invalid Decision settings');
      const revision: string = value.revision;
      if (!Object.hasOwn(value, 'providers')) {
        // The original single-provider file already points at a secure credential.
        if (value.configuration === null && value.credentialRef === undefined) {
          return { revision, activeProviderId: null, providers: [] };
        }
        const provider = parseStoredProvider('legacy', value.configuration, value.credentialRef);
        return { revision, activeProviderId: provider.id, providers: [provider] };
      }
      if (!Array.isArray(value.providers) || value.providers.length > maxProviders) throw new Error('Invalid Decision settings');
      const providers: StoredProvider[] = value.providers.map((provider: Record<string, unknown>) =>
        parseStoredProvider(provider?.id, provider?.configuration, provider?.credentialRef));
      const ids = new Set(providers.map(provider => provider.id));
      const credentials = providers.flatMap(provider => provider.credentialRef ? [provider.credentialRef] : []);
      const activeProviderId = value.activeProviderId;
      const modelBinding = value.modelBinding === undefined ? undefined : parseDecisionModelBinding(value.modelBinding);
      if (ids.size !== providers.length || new Set(credentials).size !== credentials.length ||
          (activeProviderId !== null && !ids.has(activeProviderId) && !(activeProviderId === DECISION_MODEL_ID && modelBinding))) throw new Error('Invalid Decision settings');
      return { revision, activeProviderId, providers, ...(modelBinding && { modelBinding }) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 'initial', activeProviderId: null, providers: [] };
      throw error;
    }
  }
  async snapshot(): Promise<DecisionSnapshot> {
    const { providers, ...settings } = this.read();
    return { ...settings, providers: await Promise.all(providers.map(async ({ id, configuration, credentialRef }) => {
      const preview = credentialRef ? await this.options.broker?.preview(credentialRef).catch(() => undefined) : undefined;
      return { id, configuration, credentialConfigured: preview?.configured === true,
        ...(credentialRef && !preview?.configured && { credentialUnavailable: true }) };
    })) };
  }
  private async directory(accounts?: ProviderAccountSnapshot) {
    const generation = this.providerGeneration;
    const [snapshot, settings] = await Promise.all([accounts ?? this.options.directory?.snapshot(), this.options.providerSettings()]);
    if (generation !== this.providerGeneration) throw new Error('Provider settings changed. Please try again.');
    return { snapshot, settings };
  }
  async savedOpenAIAccounts() {
    const { snapshot, settings } = await this.directory();
    return snapshot && decisionModelChoices(snapshot, settings)
      .filter(({ account }) => account.executionBindingId === 'openai')
      .map(({ account: {accountId, displayName} }) => ({accountId, displayName}));
  }
  private async resolveModel(binding: DecisionModelBinding, accounts?: ProviderAccountSnapshot) {
    const { snapshot, settings } = await this.directory(accounts);
    const choice = snapshot && resolveDecisionModel(snapshot, settings, binding);
    if (!choice) throw new Error('The selected Decision model or account is unavailable.');
    return choice;
  }
  private async serviceReady(provider: StoredProvider): Promise<boolean> {
    const {configuration, credentialRef} = provider;
    if (configuration.source === 'openai' && configuration.model !== decisionPresets.openai.model) return false;
    if (!credentialRef) return configuration.source === 'custom';
    return (await this.options.broker?.preview(credentialRef).catch(() => undefined))?.configured === true;
  }
  private async checkConfiguration(accounts?: ProviderAccountSnapshot): Promise<boolean> {
    const settings = this.read();
    const active = settings.providers.find(provider => provider.id === settings.activeProviderId);
    const binding = savedBinding(settings, settings.activeProviderId, active);
    if (binding) return this.resolveModel(binding, accounts).then(() => true, () => false);
    return !!active && this.serviceReady(active);
  }
  isConfigured(accounts?: ProviderAccountSnapshot): Promise<boolean> {
    // A runtime account refresh has already read the redacted directory.
    if (accounts) return this.checkConfiguration(accounts);
    // Multiple engine connections share only the in-flight metadata lookup.
    if (this.discovery) return this.discovery;
    const pending = this.checkConfiguration().finally(() => {
      if (this.discovery === pending) this.discovery = undefined;
    });
    this.discovery = pending;
    return pending;
  }
  providerSettingsChanged(): void {
    this.providerGeneration++;
    this.discovery = undefined;
    for (const listener of this.configurationListeners) listener();
  }
  onConfigurationChanged(listener: () => void): () => void {
    this.configurationListeners.add(listener);
    return () => this.configurationListeners.delete(listener);
  }
  evaluateTool(input: DecisionInput, signal: AbortSignal, timeoutMs: number): Promise<DecisionResult> {
    return this.evaluate('tool', randomUUID(), input, signal, timeoutMs);
  }
  async command(owner: number, raw: unknown, assertCurrent: () => void = () => undefined): Promise<DecisionSnapshot | DecisionResult | void> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Decision command');
    const command = raw as DecisionCommand;
    switch (command.action) {
      case 'get': return this.snapshot();
      case 'selectModel':
      case 'save':
      case 'activate':
      case 'remove': return this.mutate(command, assertCurrent);
      case 'cancel': {
        const operation = this.operations.get(command.operationId);
        if (operation?.owner === owner) operation.abort.abort();
        return;
      }
      case 'evaluate': return this.evaluate(owner, command.operationId, command.input, undefined, undefined, command.providerId, command.revision);
      default: throw new Error('Unknown Decision command');
    }
  }
  private async mutate(command: DecisionMutation, assertCurrent: () => void): Promise<DecisionSnapshot> {
    if (this.busy) throw new Error('Decision settings are being saved');
    this.busy = true;
    let newCredentialRef: string | undefined;
    let committed = false;
    try {
      const current = this.read();
      const generation = this.providerGeneration;
      if (command.revision !== current.revision) throw new Error('Decision settings changed in another window. Reload before saving.');
      const existing = current.providers.find(provider => provider.id === command.providerId);
      const next: Stored = { ...current, revision: randomUUID() };
      let obsoleteCredentialRef: string | undefined;

      if (command.action === 'selectModel') {
        if (Object.keys(command).some(key => !['action', 'binding', 'revision'].includes(key))) throw new Error('Invalid Decision model selection');
        const binding = parseDecisionModelBinding(command.binding);
        await this.resolveModel(binding);
        next.modelBinding = binding;
        next.activeProviderId = DECISION_MODEL_ID;
      } else if (command.action === 'activate') {
        const binding = savedBinding(current, command.providerId, existing);
        if (binding) await this.resolveModel(binding);
        else if (command.providerId !== null && (!existing || !await this.serviceReady(existing))) throw new Error('Decision provider is unavailable');
        next.activeProviderId = command.providerId;
      } else if (command.action === 'remove' && command.providerId === DECISION_MODEL_ID && current.modelBinding) {
        delete next.modelBinding;
        if (next.activeProviderId === DECISION_MODEL_ID) next.activeProviderId = null;
      } else if (command.action === 'remove') {
        if (!existing) throw new Error('Decision provider is unavailable');
        next.providers = current.providers.filter(provider => provider !== existing);
        if (next.activeProviderId === existing.id) next.activeProviderId = null;
        obsoleteCredentialRef = existing.credentialRef;
      } else {
        if (command.providerId !== undefined && !existing) throw new Error('Decision provider is unavailable');
        if (!existing && current.providers.length >= maxProviders) throw new Error('Too many Decision providers');
        const configuration = parseDecisionConfiguration(command.configuration);
        if (configuration.source === 'openai' && configuration.model !== decisionPresets.openai.model) throw new Error('Unsupported OpenAI Decisions model');
        if (configuration.accountId) {
          await this.resolveModel({ profileId: 'openai', accountId: configuration.accountId, model: configuration.model });
        }
        const sameEndpoint = configuration.endpoint === existing?.configuration.endpoint &&
          configuration.protocol === existing?.configuration.protocol;
        let credentialRef = sameEndpoint && !configuration.accountId ? existing?.credentialRef : undefined;
        if (command.credential !== undefined && command.credential !== '') {
          if (configuration.accountId) throw new Error('Select either a saved account or a separate API key');
          if (typeof command.credential !== 'string' || !command.credential.trim() || /[\u0000-\u001f\u007f]/.test(command.credential) || command.credential.length > 16384) throw new Error('Invalid API key');
          if (!this.options.broker) throw new Error('Secure credential storage is unavailable');
          // An interrupted save leaves the original credential binding intact.
          credentialRef = `decision.${createHash('sha256').update(randomUUID()).digest('hex').slice(0, 48)}`;
          newCredentialRef = credentialRef;
          await this.options.broker.set(credentialRef, command.credential);
        } else if (command.credential === '') credentialRef = undefined;
        const provider = { id: existing?.id ?? randomUUID(), configuration, credentialRef };
        next.providers = existing ? current.providers.map(entry => entry === existing ? provider : entry) : [...current.providers, provider];
        if (current.providers.length === 0 && !current.modelBinding) next.activeProviderId = provider.id;
        if (next.activeProviderId === provider.id && configuration.source !== 'custom' && !configuration.accountId && !credentialRef) next.activeProviderId = null;
        if (existing?.credentialRef !== credentialRef) obsoleteCredentialRef = existing?.credentialRef;
      }
      if (generation !== this.providerGeneration && (command.action === 'selectModel' ||
          (command.action === 'activate' && savedBinding(current, command.providerId, existing)) ||
          (command.action === 'save' && command.configuration.accountId))) throw new Error('Provider settings changed. Please try again.');
      if (this.read().revision !== current.revision) throw new Error('Decision settings changed while saving. Reload before saving.');
      assertCurrent();
      const serialized = JSON.stringify(next);
      if (Buffer.byteLength(serialized) > maxSettingsBytes) throw new Error('Decision settings are too large');
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, this.path);
      committed = true;
      this.providerSettingsChanged();
      if (obsoleteCredentialRef) await this.options.broker?.delete(obsoleteCredentialRef).catch(() => undefined);
      const snapshot = await this.snapshot();
      this.options.changed(snapshot);
      return snapshot;
    } finally {
      if (!committed && newCredentialRef) await this.options.broker?.delete(newCredentialRef).catch(() => undefined);
      this.busy = false;
    }
  }
  private async evaluate(owner: number | string, operationId: string, input: DecisionInput, signal?: AbortSignal, timeoutMs = 30_000, providerId?: string, revision?: string): Promise<DecisionResult> {
    if (signal?.aborted) throw new Error('Decision operation cancelled');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('Invalid Decision timeout');
    if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(operationId) || this.operations.has(operationId)) throw new Error('Invalid Decision operation ID');
    if (this.operations.size >= 8) throw new Error('Decision service is busy');
    if (!input || typeof input !== 'object' || !input.questions || typeof input.questions !== 'object' || Array.isArray(input.questions)) throw new Error('Invalid Decision input');
    const settings = this.read();
    if (revision !== undefined && revision !== settings.revision) throw new Error('Decision settings changed. Reload before testing.');
    const target = providerId ?? settings.activeProviderId;
    const provider = settings.providers.find(entry => entry.id === target);
    const binding = savedBinding(settings, target, provider);
    if (!provider && !binding) throw new Error('Choose and save a Decision service first');
    const abort = new AbortController(); this.operations.set(operationId, { owner, abort });
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, timeoutMs);
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('Decision operation cancelled or timed out'));
      abort.signal.addEventListener('abort', onAbort, { once: true });
    });
    const perform = async () => {
      const checkOwner = this.options.consent?.captureOwner();
      const generation = this.providerGeneration;
      let envelope: { endpoint: string; credential: string | null; protocol: string; request: unknown };
      if (binding) {
        envelope = await this.modelEnvelope(binding, input, abort.signal);
      } else {
        const { configuration: config, credentialRef } = provider!;
        if (config.source === 'openai' && config.model !== decisionPresets.openai.model) throw new Error('Unsupported OpenAI Decisions model');
        let credential: string | undefined;
        if (credentialRef) {
          credential = await this.options.broker?.resolve(credentialRef);
          if (!credential) throw new Error('Decision API key is unavailable');
        }
        if (config.source !== 'custom' && !credential) throw new Error('Configure an API key for this Decision service');
        envelope = { endpoint: config.endpoint, protocol: config.protocol, credential: credential ?? null,
          request: { model: { backend: config.protocol, account: 'endpoint', model: config.model }, state_revision: 0, state: input.state, images: input.images ?? [], questions: input.questions } };
      }
      if (this.options.consent) {
        const route = { service: 'Decision' as const, endpoint: envelope.endpoint, model: binding?.profileId };
        checkOwner?.();
        await this.options.consent.request(route);
        checkOwner?.();
        this.options.consent.assert(route);
      }
      if (abort.signal.aborted) throw new Error('Decision operation cancelled or timed out');
      if (binding && generation !== this.providerGeneration) throw new Error('Provider settings changed before dispatch.');
      if (settings.revision !== this.read().revision) throw new Error('Decision settings changed before dispatch.');
      const result = await (this.options.execute ?? ((value, signal) => this.run(value, signal)))(envelope, abort.signal);
      if (abort.signal.aborted) throw new Error('Decision operation cancelled or timed out');
      return result;
    };
    const running = perform();
    // Cancellation returns promptly, but non-abortable credential work still owns its slot.
    void running.then(() => this.operations.delete(operationId), () => this.operations.delete(operationId));
    try { return await Promise.race([running, cancelled]); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); abort.signal.removeEventListener('abort', onAbort); }
  }
  private async modelEnvelope(binding: DecisionModelBinding, input: DecisionInput, signal: AbortSignal) {
    const { account, protocol, endpoint } = await this.resolveModel(binding);
    signal.throwIfAborted();
    const launch = await this.options.directory?.launchApiKeyAccount(account.accountId, account.providerId, account.executionBindingId, signal);
    signal.throwIfAborted();
    const current = launch?.providerAccounts.accounts.find(a => a.accountId === account.accountId);
    const grant = launch?.providerAccountCredentials[account.accountId];
    if (!current?.enabled || launch?.providerAccounts.storeScope !== account.credentialRef.storeScope ||
        current.executionBindingId !== binding.profileId || current.providerId !== account.providerId ||
        current.identityGeneration !== account.identityGeneration || current.credentialRef.storeScope !== account.credentialRef.storeScope ||
        current.credentialRef.secretRef !== account.credentialRef.secretRef ||
        current.authKind !== 'api_key' || grant?.kind.kind !== 'api_key' || !grant.kind.key.trim() || grant.identity_generation !== current.identityGeneration) {
      throw new Error('The selected Decision model or account is unavailable.');
    }
    // A different process can modify the effective profile or revoke an
    // account while Keychain is locked, without firing a local change event.
    const latest = await this.resolveModel(binding);
    if (latest.endpoint !== endpoint || latest.protocol !== protocol || latest.account.providerId !== account.providerId ||
        latest.account.identityGeneration !== current.identityGeneration || latest.account.credentialRef.storeScope !== current.credentialRef.storeScope ||
        latest.account.credentialRef.secretRef !== current.credentialRef.secretRef) throw new Error('Provider settings changed before dispatch.');
    return { endpoint, protocol, credential: grant.kind.key,
      request: { model: { backend: protocol, account: account.accountId, model: binding.model },
        state_revision: 0, state: input.state, images: input.images ?? [], questions: input.questions } };
  }
  private run(envelope: unknown, signal: AbortSignal): Promise<DecisionResult> {
    const input = JSON.stringify(envelope);
    if (Buffer.byteLength(input) > 16 * 1024 * 1024) return Promise.reject(new Error('Decision input exceeds 16 MiB'));
    return new Promise((resolve, reject) => {
      const child = spawn(resolveServerBin(this.options), ['--decision-service-json'], { env: buildBridgeEnvironment(process.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const chunks: Buffer[] = []; let size = 0; let settled = false;
      const finish = (error?: Error, value?: DecisionResult) => { if (settled) return; settled = true; signal.removeEventListener('abort', cancel); if (error) { child.kill(); reject(error); } else resolve(value!); };
      const cancel = () => finish(new Error('Decision operation cancelled or timed out'));
      signal.addEventListener('abort', cancel, { once: true }); if (signal.aborted) cancel();
      child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 16 * 1024 * 1024) finish(new Error('Decision response exceeds 16 MiB')); else chunks.push(chunk); });
      child.stderr.on('data', () => undefined);
      child.once('error', error => finish(error)); child.stdin.once('error', error => finish(error));
      child.once('close', code => {
        if (settled) return;
        if (code !== 0) return finish(new Error('Decision service could not complete the operation'));
        try { const response = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (response.error) finish(new Error(String(response.error))); else if (response.result?.answers && response.result?.usage) finish(undefined, response.result); else finish(new Error('Invalid Decision response')); }
        catch { finish(new Error('Invalid Decision response')); }
      });
      child.stdin.end(input);
    });
  }
  cancelOwner(owner: number): void { for (const op of this.operations.values()) if (op.owner === owner) op.abort.abort(); }
  dispose(): void { this.configurationListeners.clear(); for (const op of this.operations.values()) op.abort.abort(); }
}
