import { execFile } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { buildBridgeEnvironment, buildCredentialEnvelope } from '../host-utils.js';
import { resolveServerBin } from '../bridgeDiscovery.js';
import { validateTeamModelRoute, type TeamModelSelection } from './privateStore.js';

interface Options {
  configHome: string;
  globalConfigPath?: string;
  root: string;
  isPackaged?: boolean;
  resourcesPath?: string;
  serverBin?: string;
  catalogCredentials(): Promise<Pick<Parameters<typeof buildCredentialEnvelope>[0], 'providerAccounts' | 'providerAccountHome'>>;
}
interface ModelListing {
  provider_id: string;
  request_model: string;
  canSelect: boolean;
  team_route?: unknown;
}
interface Catalog { models: ModelListing[]; version: string }
const unavailable = () => new Error('TEAM_MODEL_UNAVAILABLE');

/** Account metadata only. No user tools, MCP configuration or application workspaces are involved. */
export class TeamModelCatalog {
  private pending?: Promise<Catalog>;
  constructor(private readonly options: Options) {}

  private async configVersion(): Promise<string> {
    const paths = [join(this.options.configHome, 'settings.json'), join(this.options.configHome, '.config.json'),
      ...(this.options.globalConfigPath ? [this.options.globalConfigPath] : [])];
    return JSON.stringify(await Promise.all(paths.map(async path => {
      try {
        const value = await stat(path, { bigint: true });
        return [path, String(value.ino), String(value.size), String(value.mtimeNs), String(value.ctimeNs)];
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [path, 'absent']; throw error; }
    })));
  }

  private async read(): Promise<Catalog> {
    const { root: cwd, configHome, globalConfigPath } = this.options;
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const env = buildBridgeEnvironment(process.env);
    if (this.options.isPackaged) {
      const runtime = join(this.options.resourcesPath ?? process.resourcesPath, 'gstreamer');
      if (process.platform === 'linux') env.LD_LIBRARY_PATH = join(runtime, 'lib');
      if (process.platform === 'win32') env.PATH = [join(runtime, 'bin'), env.PATH].filter(Boolean).join(';');
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const version = await this.configVersion();
      const { providerAccounts, providerAccountHome } = await this.options.catalogCredentials();
      const credentials = JSON.parse(buildCredentialEnvelope({ providerAccounts, providerAccountHome }));
      const frame = JSON.stringify({ type: 'catalog', protocolVersion: 1, cwd, configHome, globalConfigPath, credentials });
      if (Buffer.byteLength(frame) > 116 * 1024 * 1024) throw unavailable();
      const output = await new Promise<string>((resolve, reject) => {
        const child = execFile(resolveServerBin(this.options), ['--team-model-catalog'], {
          cwd, env, windowsHide: true, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
        }, (error, stdout) => error ? reject(unavailable()) : resolve(stdout));
        child.stdin!.on('error', () => reject(unavailable()));
        child.stdin!.end(frame + '\n');
      });
      let result;
      try { result = JSON.parse(output); } catch { throw unavailable(); }
      if (result?.type !== 'team_models' || result.protocolVersion !== 1 || !Array.isArray(result.models)
        || result.models.length > 10_000 || !result.models.every((row: ModelListing) => typeof row?.provider_id === 'string'
          && typeof row.request_model === 'string' && typeof row.canSelect === 'boolean')) throw unavailable();
      // A fresh provider home may initialize metadata on first read.
      if (version === await this.configVersion()) return { models: result.models, version };
    }
    throw unavailable();
  }

  async teamModelRoute(selected: string): Promise<TeamModelSelection> {
    const catalog = await (this.pending ??= this.read().finally(() => { this.pending = undefined; }));
    const assertCurrent = async () => { if (await this.configVersion() !== catalog.version) throw unavailable(); };
    const models = catalog.models.filter(model => selected === `${model.provider_id}/${model.request_model}` || selected === model.request_model);
    if (models.length !== 1) throw new Error('TEAM_MODEL_UNAVAILABLE');
    const model = models[0]!;
    if (!model.team_route) throw new Error('TEAM_MODEL_UNSUPPORTED');
    const route = structuredClone(model.team_route);
    validateTeamModelRoute(route);
    if (!model.canSelect) throw new Error('TEAM_MODEL_UNAVAILABLE');
    const snapshot = (await this.options.catalogCredentials())?.providerAccounts;
    const selectedProvider = snapshot?.accounts.find(account => account.executionBindingId === route.model_provider)?.providerId;
    const bindings = new Set(snapshot?.accounts.filter(account => account.providerId === selectedProvider).map(account => account.executionBindingId) ?? []);
    const profiles = [route.model_profile];
    for (const candidate of catalog.models) {
      if (!candidate.team_route) continue;
      const related = structuredClone(candidate.team_route);
      validateTeamModelRoute(related);
      if (related.model_provider === route.model_provider || !bindings.has(related.model_provider)
        || related.model_id !== route.model_id) continue;
      if (!profiles.some(profile => JSON.stringify(profile) === JSON.stringify(related.model_profile))) profiles.push(related.model_profile);
    }
    await assertCurrent();
    return { route, profiles, assertCurrent };
  }
}
