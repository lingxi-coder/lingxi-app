import { execFileSync } from 'node:child_process';

export interface MarketFileEdit {
  path: string;
  before: string | null;
  after: string | null;
}

type Request = { action: 'read'; paths: string[] }
  | { action: 'apply'; edits: MarketFileEdit[] }
  | { action: 'recover' };

export const marketUpgradeJournal = '.market-upgrade.json';

/** The bundled filesystem helper checks every path segment and owns the durable commit. */
export function botMarketFiles(binary: string, root: string, botId: string, request: Request): string {
  try {
    const header = { root, botId, action: request.action };
    const encode = (text: string | null) => text === null ? null : Buffer.from(text).toString('base64');
    const input = request.action === 'apply'
      ? Buffer.concat([Buffer.from(JSON.stringify(header).slice(0, -1) + ',"edits":['),
        ...request.edits.map(({ path, before, after }, index) => Buffer.from((index ? ',' : '') +
          JSON.stringify({ path, before: encode(before), after: encode(after) }))), Buffer.from(']}')])
      : JSON.stringify({ ...header, ...request });
    return execFileSync(binary, ['--bot-market-files'], {
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // The old and new release may together name 200 Skills of up to 1 MiB each.
      maxBuffer: 280 * 1024 * 1024,
      timeout: 30_000,
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr;
    if (stderr?.includes('BOT_UPGRADE_CHANGED')) throw new Error('BOT_UPGRADE_CHANGED');
    if (stderr?.includes('UNSAFE_BOT_UPGRADE')) throw new Error('BOT_UPGRADE_UNSAFE_FILE');
    throw new Error('BOT_UPGRADE_STORAGE', { cause: error });
  }
}
