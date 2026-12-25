import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// A sandboxed preload cannot load a second file. The production build moves a
// module that two preloads use at runtime into a shared chunk, and then neither
// of them starts: the app opens without its host.
test('no two preload scripts share a runtime module', async () => {
  const config = await readFile(join(root, 'electron.vite.config.ts'), 'utf8');
  const entries = [...new Set([...config.matchAll(/'(src\/preload\/[^']+\.ts)'/g)].map(match => match[1]))];
  assert.ok(entries.length >= 6, 'the preload entries are read from the build configuration');
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: entries, outdir: join(root, 'out-unused'), write: false, metafile: true,
    bundle: true, splitting: true, format: 'esm', platform: 'node', external: ['electron'], logLevel: 'error',
  });
  const shared = Object.values(metafile.outputs).filter(output => !output.entryPoint)
    .flatMap(output => Object.entries(output.inputs).filter(([, input]) => input.bytesInOutput > 0).map(([path]) => path));
  assert.deepEqual(shared, []);
});
