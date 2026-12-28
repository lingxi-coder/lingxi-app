import type { ComputerSettingsCommand, ComputerSettingsSnapshot } from '../../src/shared/computerSettings';
let state: ComputerSettingsSnapshot = {
  revision: 'r0', enabled: true,
  apps: [{ bundleId: 'com.apple.finder', displayName: 'Finder', permission: 'allow' }, { bundleId: 'com.docker.docker', displayName: 'Docker', permission: 'deny' }],
  browser: { selectedBrowser: 'chrome', history: 'ask', siteTools: true, fullCdp: false, defaultBrowsing: 'ask', defaultDownloads: 'ask', sites: [] },
  browserStatus: { browserId: 'chrome', installed: false, connected: false, extensionDirectory: '/controlled/extension' },
  capabilities: { computer: true, browser: true, lockedUse: false, excel: false },
};
let revision = 0, failNext = '', holdNext = false;
let release: (() => void) | undefined;
const commands: ComputerSettingsCommand[] = [];
const listeners = new Set<(snapshot: ComputerSettingsSnapshot) => void>();
const copy = () => structuredClone(state);
const publish = () => { state = { ...state, revision: `r${++revision}` }; for (const listener of listeners) listener(copy()); };
export const computerHost = {
  applicationIcon: { get: async () => null },
  computerSettings: {
    onChanged(listener: (snapshot: ComputerSettingsSnapshot) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    async execute(command: ComputerSettingsCommand) {
      if (command.action === 'get') return copy();
      commands.push(structuredClone(command));
      if (holdNext) { holdNext = false; await new Promise<void>((resolve) => { release = resolve; }); }
      if (failNext) { const error = failNext; failNext = ''; throw new Error(error); }
      if (command.revision !== state.revision) throw new Error('Settings changed; reload.');
      switch (command.action) {
        case 'selectBrowser': state.browser.selectedBrowser = command.browserId; state.browserStatus.browserId = command.browserId; state.browserStatus.installed = false; state.browserStatus.connected = false; break;
        case 'setEnabled': state.enabled = command.enabled; break;
        case 'setApplication': {
          const existing = state.apps.find((app) => app.bundleId === command.bundleId);
          if (existing) existing.permission = command.permission;
          else state.apps.push({ bundleId: command.bundleId, displayName: 'Installed app', permission: command.permission });
          break;
        }
        case 'removeApplication': state.apps = state.apps.flatMap(app => app.bundleId !== command.bundleId ? [app] : app.permission === 'allow' ? [{ ...app, permission: 'deny' as const }] : []); break;
        case 'setBrowser': (state.browser as unknown as Record<string, unknown>)[command.key] = command.value; break;
        case 'setSite': {
          const url = new URL(command.origin);
          if (!['http:', 'https:'].includes(url.protocol) || command.origin !== url.origin) throw new Error('Use an exact HTTP or HTTPS origin.');
          state.browser.sites = state.browser.sites.filter((site) => site.origin !== command.origin);
          state.browser.sites.push({ origin: command.origin, browsing: command.browsing, downloads: command.downloads });
          break;
        }
        case 'removeSite': state.browser.sites = state.browser.sites.filter((site) => site.origin !== command.origin); break;
        case 'installBrowser': state.browserStatus.installed = true; break;
        case 'retryBrowser': state.browserStatus.connected = state.browserStatus.installed; break;
        case 'removeBrowser': state.browserStatus.installed = false; state.browserStatus.connected = false; break;
        case 'showExtension': break;
      }
      publish(); return copy();
    },
  },
};
export const computerSettingsFixture = {
  commands, hold() { holdNext = true; }, release() { release?.(); release = undefined; }, fail(message: string) { failNext = message; },
  external(enabled: boolean) { state.enabled = enabled; publish(); },
  unavailable() { state.error = 'Device settings are unreadable'; state.capabilities.computer = false; state.capabilities.browser = false; publish(); },
};
