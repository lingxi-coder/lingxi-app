// Web variant of computer-use/apps/desktop/src/main/headless/ownedBrowser.ts.
// Keep the private profile and pipe-only transport. The offline fixture launcher
// deliberately disables DNS and JS and must never be relaxed for web sessions.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rm } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import type { BrowserId } from '../shared/browserCatalog.js';

export function executable(id: BrowserId | null) {
  const names = { chrome: 'Google Chrome', chromium: 'Chromium', brave: 'Brave Browser', edge: 'Microsoft Edge' };
  if (!id || id === 'safari' || id === 'firefox') throw new Error('Select a Chromium browser in Computer use settings');
  const name = names[id];
  const path = ['/Applications', join(homedir(), 'Applications')]
    .map((root) => join(root, name + '.app', 'Contents/MacOS', name))
    .find((p) => existsSync(p));
  if (!path) throw new Error(name + ' is not installed');
  return path;
}

type Reply = Record<string, any>;
export class HeadlessPipe {
  private next = 0;
  private pending = new Map<number, (error?: Error, value?: Reply) => void>();
  private readonly input: Writable;
  private readonly child;
  closed = false;
  onClose?: () => void;
  onEvent?: (method: string, params: Reply, session: string) => void;

  constructor(chrome: string) {
    const profile = mkdtempSync(join(tmpdir(), 'cu-headless-owned-'));
    const cleanup = () => rm(profile, { recursive: true, force: true, maxRetries: 3 }, () => {});
    try {
      this.child = spawn(
        chrome,
        [
          '--headless',
          '--remote-debugging-pipe',
          '--user-data-dir=' + profile,
          '--no-startup-window',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-sync',
          '--disable-extensions',
          '--disable-component-update',
          '--disable-default-apps',
          '--password-store=basic',
          '--use-mock-keychain',
        ],
        {
          cwd: profile,
          env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG },
          stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
    } catch (error) {
      cleanup();
      throw error;
    }
    const child = this.child;
    this.input = child.stdio[3] as Writable;
    const output = child.stdio[4] as import('node:stream').Readable;
    child.once('close', () => {
      this.close();
      cleanup();
    });
    for (const stream of [child, this.input, output]) stream.on('error', () => this.close());
    let buffer = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 16 * 1024 * 1024) return this.close();
      for (let end; (end = buffer.indexOf('\0')) >= 0;) {
        try {
          const msg = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (msg.id) this.pending.get(msg.id)?.(msg.error ? new Error(msg.error.message) : undefined, msg.result);
          else this.onEvent?.(msg.method, msg.params, msg.sessionId);
        } catch {
          this.close();
          return;
        }
      }
    });
  }

  send(method: string, params: Reply = {}, sessionId?: string): Promise<Reply> {
    if (this.pending.size >= 512) this.close();
    if (this.closed) return Promise.reject(new Error('Browser closed'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.close(), 15000);
      this.pending.set(id, (error, value) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value ?? {});
      });
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
    for (const done of this.pending.values()) done(new Error('Browser disconnected'));
    this.input.end();
    const child = this.child;
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
  }
}
