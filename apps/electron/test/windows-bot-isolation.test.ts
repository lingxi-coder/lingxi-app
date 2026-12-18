import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveServerBin } from '../src/main/bridgeDiscovery.js';
import { windowsBotAvailable, windowsPrivateStorage } from '../src/main/bots/windowsIsolation.js';

if (process.platform === 'win32') {
  test('native Bot shell has no inherited credentials, host file access or child processes', t => {
    const root = mkdtempSync(join(tmpdir(), 'lingxi-bot-scope-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'private');
    windowsPrivateStorage(dir, 'create');
    const file = join(dir, 'private.txt');
    writeFileSync(file, 'host');
    const info = statSync(file, { bigint: true });
    assert.equal(windowsPrivateStorage(file, 'file'), String(info.dev) + ':' + String(info.ino));
    const alias = join(dir, 'alias');
    linkSync(file, alias);
    assert.throws(() => windowsPrivateStorage(file, 'file'), /UNSAFE_TEAM_STORAGE/);
    unlinkSync(alias);
    assert.equal(windowsPrivateStorage(file, 'file'), String(info.dev) + ':' + String(info.ino));
    assert.equal(windowsBotAvailable(), true);
    const input = [
      "if ($env:BOT_ISOLATION_SENTINEL) { exit 11 }",
      "if (Test-Path -LiteralPath '" + file.replaceAll("'", "''") + "' -ErrorAction SilentlyContinue) { exit 12 }",
      "try { Start-Process -FilePath 'cmd.exe' -ArgumentList '/c exit' -Wait -ErrorAction Stop; exit 13 } catch {}",
      'exit 23',
    ].join('; ');
    const child = spawnSync(resolveServerBin(), ['--windows-bot-shell', input], {
      env: { ...process.env, BOT_ISOLATION_SENTINEL: 'test-only' }, timeout: 30_000, windowsHide: true,
    });
    assert.equal(child.status, 23, 'only an isolated PowerShell process may return the test marker');
  });
}
