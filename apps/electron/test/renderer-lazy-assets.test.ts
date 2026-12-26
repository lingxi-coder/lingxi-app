import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import {
  canHighlightCode, highlightCodeForDisplay, loadCodeHighlighter,
} from '../src/renderer/components/CodeBlock';

test('code stays readable before the first shared load and streaming fences never highlight', async () => {
  const source = 'const answer = "<script>";';
  assert.equal(canHighlightCode('', 'js'), false);
  assert.equal(canHighlightCode(source, 'txt'), false);
  assert.equal(canHighlightCode('x'.repeat(20_001)), false);
  assert.equal(highlightCodeForDisplay(source, 'js', true).html, undefined);
  const loaded = loadCodeHighlighter();
  assert.equal(loadCodeHighlighter(), loaded);
  await loaded;
  assert.equal(highlightCodeForDisplay(source, 'js', false).html, undefined);
  assert.match(highlightCodeForDisplay(source, 'js', true).html!, /hljs-keyword/);
  assert.doesNotMatch(highlightCodeForDisplay(source, 'js', true).html!, /<script>/);
});

test('production renderer splits calling, highlighting and terminal libraries from their components', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const result = await build({
    root, configFile: false, logLevel: 'error', publicDir: false,
    resolve: { dedupe: ['react', 'react-dom', 'livekit-client'], alias: { '@renderer': join(root, 'src/renderer') } },
    build: {
      write: false, minify: false, reportCompressedSize: false,
      rollupOptions: {
        input: {
          call: join(root, '../../packages/teams/TeamCallButton.tsx'),
          code: join(root, 'src/renderer/components/CodeBlock.tsx'),
          terminal: join(root, 'src/renderer/components/TerminalPanel.tsx'),
        },
        preserveEntrySignatures: 'strict',
      },
    },
  });
  assert.ok(!Array.isArray(result) && 'output' in result);
  const chunks = result.output.filter(file => file.type === 'chunk');
  const eager = new Set(chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName));
  for (const file of eager) {
    for (const dependency of chunks.find(chunk => chunk.fileName === file)?.imports ?? []) eager.add(dependency);
  }
  for (const name of ['livekit-client', 'highlight.js', '@xterm/xterm', '@xterm/addon-fit']) {
    const owners = chunks.filter(chunk => Object.keys(chunk.modules).some(path => path.includes('/node_modules/' + name + '/')));
    assert.ok(owners.length, name + ' is present in the renderer');
    assert.ok(owners.every(chunk => !eager.has(chunk.fileName)), name + ' loads on demand');
  }
});

test('settings shell and page CSS load with their routes, including standalone offline IM', async () => {
  const { readFileSync } = await import('node:fs');
  const renderer = (file: string) => readFileSync(new URL('../src/renderer/' + file, import.meta.url), 'utf8');
  const app = renderer('App.tsx');
  assert.doesNotMatch(app, /import \{ SettingsScreen \} from/);
  assert.match(app, /import\('\.\/components\/settings\/SettingsScreen'\)/);
  assert.match(app, /<Suspense fallback=\{<SettingsStatus/);
  assert.doesNotMatch(renderer('main.tsx') + renderer('global.css'), /\/settings\/[^'"\n]+\.css/);
  assert.match(renderer('components/settings/SettingsScreen.tsx'), /import '\.\/SettingsScreen.css'/);
  assert.match(renderer('components/settings/pages/ImConnections.tsx'), /import '\.\.\/SettingsScreen.css'/);
  for (const page of ['ProviderAccounts', 'ComputerUse', 'McpServers', 'Skills', 'Hooks', 'Notifications']) {
    assert.ok(renderer('components/settings/pages/' + page + '.tsx').includes("import './" + page + ".css'"));
  }
});
