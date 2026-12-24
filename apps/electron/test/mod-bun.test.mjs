import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { MOD_BUN_VERSION, MOD_BUN_REVISION, inspectModBun, prepareModBun, stageModBun, verifyModBun } from '../scripts/mod-bun.mjs';
import { DEFAULT_SECRET_CANARY, scanTreeForForbiddenContent } from '../scripts/package-support.mjs';

const configured = process.env.LINGXI_MOD_BUN_EXECUTABLE || 'bun';
const pinnedNoticeHash = '056696884250b0d682365260cf1487a6501b1665a343ec60e23a1e647043c572';
const pinnedNoticeFile = new URL(`../vendor/mod-bun/${MOD_BUN_REVISION}/LICENSE.md`, import.meta.url);
const target = { platform: process.platform, arch: process.arch, configuredPath: configured };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
let compiler;
try {
  compiler = inspectModBun(configured, process.platform, process.arch);
} catch (error) {
  if (process.env.CI || process.env.LINGXI_MOD_BUN_EXECUTABLE) throw error;
}

test('staged Bun compiler executes classic JSX with its recorded identity offline', { skip: !compiler && 'Bun is not installed' }, async t => {
  const resources = mkdtempSync(join(tmpdir(), 'lingxi-mod-bun-'));
  try {
    const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('network disabled in this test'); });
    const prepared = await prepareModBun(target);
    assert.equal(network.mock.callCount(), 0);
    assert.equal(hash(prepared.notices), pinnedNoticeHash);
    assert.deepEqual(prepared.notices, readFileSync(pinnedNoticeFile));
    const executable = stageModBun(resources, prepared);
    const manifest = verifyModBun(resources, process.platform, process.arch);
    assert.doesNotThrow(() => scanTreeForForbiddenContent(resources));
    assert.equal(manifest.version, compiler.version);
    assert.equal(manifest.revision, compiler.revision);
    assert.equal(manifest.noticesUrl, `https://raw.githubusercontent.com/oven-sh/bun/${MOD_BUN_REVISION}/LICENSE.md`);
    assert.equal(manifest.noticesSha256, pinnedNoticeHash);
    assert.deepEqual(readFileSync(join(resources, 'Bun-LICENSE.md')), prepared.notices);
    // Run the copied compiler from a clean directory, without a globally installed runtime.
    const output = execFileSync(executable, ['--no-env-file', '--print', `
      const source = new Bun.Transpiler({loader:'tsx',macro:false}).transformSync(
        '/** @jsxRuntime classic */ /** @jsx h */ /** @jsxFrag Fragment */\\nexport default () => <Text>drawn</Text>'
      );
      const h = (type, props, ...children) => ({type,props,children});
      const Text = 'Text';
      const component = new Function('h','Text',source.replace('export default','return'))(h,Text);
      JSON.stringify(component());
    `], { cwd: resources, encoding: 'utf8', timeout: 15_000 });
    assert.deepEqual(JSON.parse(output), { type: 'Text', props: null, children: ['drawn'] });
    const original = readFileSync(executable);
    appendFileSync(executable, '\0');
    assert.throws(() => verifyModBun(resources, process.platform, process.arch), /recorded identity/);
    writeFileSync(executable, original);
    appendFileSync(join(resources, 'Bun-LICENSE.md'), 'changed');
    assert.throws(() => verifyModBun(resources, process.platform, process.arch), /recorded identity/);
    // Updating the locally recorded digest cannot bless a changed upstream notice.
    const manifestPath = join(resources, 'mod-bun.json');
    manifest.noticesSha256 = hash(readFileSync(join(resources, 'Bun-LICENSE.md')));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => verifyModBun(resources, process.platform, process.arch), /pinned upstream SHA-256/);
  } finally {
    rmSync(resources, { recursive: true, force: true });
  }
});

test('prepare fails closed for missing and one-byte-changed upstream notices', { skip: !compiler && 'Bun is not installed' }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'lingxi-mod-bun-notices-'));
  try {
    // Use a copy of the module so other tests and the tracked snapshot stay untouched.
    mkdirSync(join(scratch, 'scripts'));
    const modulePath = join(scratch, 'scripts', 'mod-bun.mjs');
    copyFileSync(new URL('../scripts/mod-bun.mjs', import.meta.url), modulePath);
    const copied = await import(pathToFileURL(modulePath));
    await assert.rejects(copied.prepareModBun(target), /Unable to read pinned Bun/);
    const folder = join(scratch, 'vendor', 'mod-bun', MOD_BUN_REVISION);
    mkdirSync(folder, { recursive: true });
    const noticePath = join(folder, 'LICENSE.md');
    const changed = readFileSync(pinnedNoticeFile);
    changed[0] ^= 1;
    writeFileSync(noticePath, changed);
    await assert.rejects(copied.prepareModBun(target), /pinned upstream SHA-256/);
    copyFileSync(pinnedNoticeFile, noticePath);
    assert.equal(hash((await copied.prepareModBun(target)).notices), pinnedNoticeHash);
    // Simulate a stale snapshot version while the binary pin still matches.
    const stalePath = join(scratch, 'scripts', 'stale-mod-bun.mjs');
    const moduleSource = readFileSync(modulePath, 'utf8').replace("version: '1.4.3',", "version: '1.4.2',");
    writeFileSync(stalePath, moduleSource);
    const stale = await import(pathToFileURL(stalePath));
    await assert.rejects(stale.prepareModBun(target), /pinned compiler revision/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('staging rejects a modified notice or wrong source before writing resources', { skip: !compiler && 'Bun is not installed' }, async () => {
  const resources = mkdtempSync(join(tmpdir(), 'lingxi-mod-bun-notice-reject-'));
  try {
    const prepared = await prepareModBun(target);
    const changed = Buffer.from(prepared.notices);
    changed[0] ^= 1;
    assert.throws(() => stageModBun(resources, { ...prepared, notices: changed }), /pinned upstream SHA-256/);
    assert.throws(() => stageModBun(resources, { ...prepared, noticesUrl: 'https://example.test/notice' }), /pinned compiler revision/);
    assert.throws(() => readFileSync(join(resources, 'mod-bun.json')), /ENOENT/);
    assert.throws(() => readFileSync(join(resources, 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun')), /ENOENT/);
  } finally {
    rmSync(resources, { recursive: true, force: true });
  }
});

test('staging rejects a compiler from another Bun release before creating package files', () => {
  const resources = mkdtempSync(join(tmpdir(), 'lingxi-mod-bun-version-'));
  try {
    assert.equal(MOD_BUN_VERSION, '1.4.3');
    assert.throws(() => stageModBun(resources, {
      version: '1.3.11', executable: '/nonexistent/compiler', platform: process.platform,
    }), /must use Bun 1\.4\.3; received 1\.3\.11/);
    assert.throws(() => stageModBun(resources, {
      version: MOD_BUN_VERSION, revision: '0000000', executable: '/nonexistent/compiler',
      platform: process.platform,
    }), /must use Bun revision/);
    assert.equal(MOD_BUN_REVISION, 'c6da4a4d3010e5553438c60f6bd76d981976867c');
    assert.throws(() => readFileSync(join(resources, 'mod-bun.json')), /ENOENT/);
  } finally {
    rmSync(resources, { recursive: true, force: true });
  }
});

test('packaging rejects Node as the Mod compiler', () => {
  assert.throws(() => inspectModBun(process.execPath, process.platform, process.arch), /working Bun executable/);
});

test('upstream compiler build prefixes do not permit developer paths or secret canaries', () => {
  const resources = mkdtempSync(join(tmpdir(), 'lingxi-mod-bun-scan-'));
  const path = join(resources, 'artifact');
  try {
    writeFileSync(path, '/Users/administrator/private/plugin.ts');
    assert.throws(() => scanTreeForForbiddenContent(resources), /absolute macOS user path/);
    writeFileSync(path, '/Users/runner/work/_temp/private/plugin.ts');
    assert.throws(() => scanTreeForForbiddenContent(resources), /absolute macOS user path/);
    writeFileSync(path, process.env.LINGXI_PACKAGE_SECRET_CANARY || DEFAULT_SECRET_CANARY);
    assert.throws(() => scanTreeForForbiddenContent(resources), /package secret canary/);
  } finally {
    rmSync(resources, { recursive: true, force: true });
  }
});
