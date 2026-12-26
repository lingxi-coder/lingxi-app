import { parentPort, workerData } from 'node:worker_threads';
import { writeAllBotSettings } from './botSettings.js';
import { BotStore, type BotLocations } from './store.js';

const { locations, except } = workerData as { locations: BotLocations; except?: string };
const store = new BotStore({
  userData: locations.userData,
  home: locations.home,
  defaultConfigHome: locations.defaultConfigHomes[0]!,
  defaultWorkspaceRoot: locations.defaultWorkspaceRoots[0]!,
});
if (store.root !== locations.root) throw new Error('Bot store changed during settings update');
// Preserve every canonical spelling denied at host startup as well as the
// current spelling if a default location was redirected in the meantime.
for (const key of ['defaultConfigHomes', 'defaultWorkspaceRoots', 'defaultGlobalConfigs'] as const) {
  store.locations[key] = [...new Set([...locations[key], ...store.locations[key]])];
}
const warnings: string[] = [];
writeAllBotSettings(store, message => warnings.push(message), except);
parentPort!.postMessage(warnings);
