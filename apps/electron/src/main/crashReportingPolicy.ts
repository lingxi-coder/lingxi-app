import { appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DiagnosticFileWriter } from './diagnostic-writer.js';

// Ordinary exit events use the bounded writer. A fatal main-process exception
// cannot rely on another turn of the event loop.
export function crashLog(userData: string) {
  const path = join(userData, 'logs', 'crashes.jsonl');
  const writer = new DiagnosticFileWriter(path, 'crashes');
  return {
    record(event: string, details: Record<string, string | number | boolean> = {}) {
      try {
        const line = JSON.stringify({ timestamp: new Date().toISOString(), event, ...details }) + '\n';
        if (event === 'main-js-uncaught') {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          appendFileSync(path, line, { mode: 0o600 });
        } else writer.add(line);
      } catch { /* Disk failures must not interfere with native crash reporting. */ }
    },
    flush: () => writer.flush(),
  };
}

/** Only fixed event categories are allowed in uploaded report annotations. */
export function crashCategory(type: string, reason: string): string | null {
  if (reason === 'oom' && type === 'renderer') return 'renderer-oom';
  if (reason !== 'crashed' && reason !== 'abnormal-exit') return null;
  if (type === 'renderer') return 'renderer-crashed';
  if (type === 'GPU') return 'gpu-crashed';
  if (type === 'Utility') return 'utility-crashed';
  return null;
}

/** Explicit acceptance flag is allowed only with a wholly isolated home/data. */
export function isIsolatedCrashProbe(root: string | undefined, tempDirectory: string, userData: string, home: string | undefined, fixedHome: string | undefined): boolean {
  if (!root || !home || !fixedHome) return false;
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  const directory = canonical(root);
  return dirname(directory) === canonical(tempDirectory)
    && basename(directory).startsWith('lingxi-crashlytics-acceptance-')
    && canonical(userData) === join(directory, 'userData')
    && canonical(home) === join(directory, 'home') && canonical(fixedHome) === canonical(home);
}
