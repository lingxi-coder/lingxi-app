import { execFile } from 'node:child_process';

export interface MarketFileEdit {
  path: string;
  before: string | null;
  after: string | null;
}

type Request = { action: 'read'; paths: string[] }
  | { action: 'recover' }
  | { action: 'apply'; edits: MarketFileEdit[] };

export const marketUpgradeJournal = '.market-upgrade.json';

function storageError(cause: unknown, stderr?: string): Error {
  if (stderr?.includes('BOT_UPGRADE_CHANGED')) return new Error('BOT_UPGRADE_CHANGED');
  if (stderr?.includes('UNSAFE_BOT_UPGRADE')) return new Error('BOT_UPGRADE_UNSAFE_FILE');
  return new Error('BOT_UPGRADE_STORAGE', { cause });
}

function* chunks(root: string, botId: string, request: Request): Generator<string> {
  if (request.action !== 'apply') {
    yield JSON.stringify({ root, botId, ...request });
    return;
  }
  yield JSON.stringify({ root, botId, action: request.action }).slice(0, -1) + ',"edits":[';
  const encode = (text: string | null) => text === null ? null : Buffer.from(text).toString('base64');
  for (const [index, { path, before, after }] of request.edits.entries())
    yield (index ? ',' : '') + JSON.stringify({ path, before: encode(before), after: encode(after) });
  yield ']}';
}

/** Stream one edit at a time to the native helper which owns the filesystem lock and durable commit. */
export function botMarketFiles(binary: string, root: string, botId: string, request: Request): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ['--bot-market-files'], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 280 * 1024 * 1024,
    }, (error, stdout, stderr) => error ? reject(storageError(error, stderr)) : resolve(stdout));
    const input = child.stdin!;
    // The exit callback reports the helper's specific error even if it closes stdin early.
    input.on('error', () => {});
    const parts = chunks(root, botId, request);
    const write = (error?: Error | null) => {
      if (error || input.destroyed) return;
      try {
        const part = parts.next();
        if (part.done) input.end();
        else input.write(part.value, write);
      } catch (cause) {
        input.destroy();
        reject(storageError(cause));
      }
    };
    write();
  });
}
