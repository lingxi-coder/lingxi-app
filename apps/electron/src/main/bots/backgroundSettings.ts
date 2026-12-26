import { Worker } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BotStore } from './store.js';

/** One worker per membership change. Only the store paths cross the thread boundary. */
export function rebuildBotSettings(store: BotStore, except?: string,
  entry = join(dirname(fileURLToPath(import.meta.url)), 'botSettingsWorker.js')): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(entry, { execArgv: [], workerData: { locations: store.locations, except } });
    let warnings: string[] | undefined;
    worker.once('message', result => { warnings = result; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && warnings) resolve(warnings);
      else reject(new Error(`Bot settings worker exited without a result (${code})`));
    });
  });
}
