import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { mapLimited } from '../teams/mapLimited.js';

const FILE_LIMIT = 500;
const IO_LIMIT = 8;

/** The desktop and remote Bot lists share one pool, but never cache a completed scan. */
export class BotActivityScanner {
  private readonly scans = new Map<string, Promise<number | undefined>>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;

  constructor(private readonly io: {
    list(path: string): Promise<string[]>;
    modified(path: string): Promise<number>;
  } = { list: path => readdir(path), modified: async path => (await stat(path)).mtimeMs }) {}

  private async run<T>(action: () => Promise<T>): Promise<T> {
    if (this.active < IO_LIMIT) this.active++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try { return await action(); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  latest(projects: string, isController: (sessionId: string) => boolean): Promise<number | undefined> {
    const pending = this.scans.get(projects);
    if (pending) return pending;
    const scan = this.scan(projects, isController).finally(() => this.scans.delete(projects));
    this.scans.set(projects, scan);
    return scan;
  }

  private async scan(projects: string, isController: (sessionId: string) => boolean): Promise<number | undefined> {
    const files: string[] = [];
    const folders = await this.run(() => this.io.list(projects)).catch(() => []);
    for (const folder of folders) {
      const dir = join(projects, folder);
      const names = await this.run(() => this.io.list(dir)).catch(() => []);
      for (const name of names) {
        if (name.endsWith('.jsonl') && !isController(name.slice(0, -'.jsonl'.length))) files.push(join(dir, name));
        if (files.length >= FILE_LIMIT) break;
      }
      if (files.length >= FILE_LIMIT) break;
    }
    let newest: number | undefined;
    await mapLimited(files, IO_LIMIT, async file => {
      const time = await this.run(() => this.io.modified(file)).catch(() => undefined);
      if (time !== undefined && (newest === undefined || time > newest)) newest = time;
    });
    return newest === undefined ? undefined : Math.floor(newest);
  }
}
