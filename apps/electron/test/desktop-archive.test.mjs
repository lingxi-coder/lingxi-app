import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertDesktopZip, desktopArchiveCreateCommand, desktopArchiveListCommand } from '../scripts/desktop-archive.mjs';

const win = {
  platform: 'win32',
  payloadRoot: 'D:\\a\\work with spaces\\dist\\stage\\win32-x64\\LingXi Code',
  artifactPath: 'D:\\a\\work with spaces\\dist\\win32-x64.zip',
};
const systemRoot = 'C:\\Windows';

test('Windows archive creation and verification select system tar, not Git Bash tar', () => {
  assert.deepEqual(desktopArchiveCreateCommand(win, systemRoot), {
    command: 'C:\\Windows\\System32\\tar.exe',
    args: ['-a', '-c', '-f', '../../win32-x64.zip', 'LingXi Code'],
    cwd: 'D:\\a\\work with spaces\\dist\\stage\\win32-x64',
  });
  assert.deepEqual(desktopArchiveListCommand(win, systemRoot), {
    command: 'C:\\Windows\\System32\\tar.exe',
    args: ['-tf', 'win32-x64.zip'], cwd: 'D:\\a\\work with spaces\\dist',
  });
  assert.throws(() => desktopArchiveCreateCommand(win, 'Windows'), /SystemRoot/);
  assert.throws(() => desktopArchiveListCommand(win, ''), /SystemRoot/);
  assert.throws(() => desktopArchiveCreateCommand({ ...win, artifactPath: 'E:\\win32-x64.zip' }, systemRoot), /same drive/);
});

test('POSIX tar commands retain the previous archive and audit arguments', () => {
  const linux = { platform: 'linux', payloadRoot: '/work/dist/stage/linux-x64/LingXi Code', artifactPath: '/work/dist/linux-x64.tar.gz' };
  assert.deepEqual(desktopArchiveCreateCommand(linux), { command: 'tar', args: ['-czf', linux.artifactPath, 'LingXi Code'], cwd: '/work/dist/stage/linux-x64' });
  assert.deepEqual(desktopArchiveListCommand(linux), { command: 'tar', args: ['-tf', linux.artifactPath] });
  const mac = { ...linux, platform: 'darwin', artifactPath: '/work/dist/darwin-arm64.zip' };
  assert.deepEqual(desktopArchiveListCommand(mac), { command: 'tar', args: ['-tf', mac.artifactPath] });
});

test('relative Windows args create and list a real ZIP with libarchive on Windows/macOS', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-archive-'));
  try {
    const cwd = join(root, 'stage', 'win32-x64');
    const payload = join(cwd, 'LingXi Code');
    const artifact = join(root, 'win32-x64.zip');
    mkdirSync(payload, { recursive: true });
    writeFileSync(join(payload, 'sample file.txt'), 'archive-content');
    const create = process.platform === 'win32'
      ? desktopArchiveCreateCommand({ ...win, payloadRoot: payload, artifactPath: artifact })
      : { ...desktopArchiveCreateCommand(win, systemRoot), command: '/usr/bin/tar', cwd };
    execFileSync(create.command, create.args, { cwd: create.cwd, stdio: 'pipe' });
    assert.doesNotThrow(() => assertDesktopZip(artifact));
    const list = process.platform === 'win32'
      ? desktopArchiveListCommand({ ...win, artifactPath: artifact })
      : { ...desktopArchiveListCommand(win, systemRoot), command: '/usr/bin/tar', cwd: root };
    const entries = execFileSync(list.command, list.args, { cwd: list.cwd, encoding: 'utf8' });
    assert.match(entries, /LingXi Code\/sample file\.txt/);
    const data = execFileSync(list.command, ['-xOf', 'win32-x64.zip', 'LingXi Code/sample file.txt'], { cwd: root });
    assert.equal(data.toString(), 'archive-content');
    execFileSync(create.command, ['-cf', 'renamed.zip', 'LingXi Code'], { cwd, stdio: 'pipe' });
    assert.throws(() => assertDesktopZip(join(cwd, 'renamed.zip')), /not a ZIP/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ZIP signature verification rejects non-ZIP, empty and truncated inputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-archive-magic-'));
  try {
    const archive = join(root, 'artifact.zip');
    for (const bytes of [Buffer.alloc(0), Buffer.from('PK'), Buffer.from('not a zip')]) {
      writeFileSync(archive, bytes);
      assert.throws(() => assertDesktopZip(archive), /not a ZIP/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
