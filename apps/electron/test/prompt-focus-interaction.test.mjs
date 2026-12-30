import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import electronBinary from 'electron';
import { runSettingsScreenProcess as runFixture } from './fixtures/settings-screen-process.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');
const composerDraftDriver = join(fixtureRoot, 'composer-draft-electron.mjs');

async function checkComposerDraft(scenario = '') {
  const rendererHtml = readFileSync(join(electronRoot, 'src/renderer/index.html'), 'utf8');
  const imagePolicy = rendererHtml.match(/\bimg-src [^;]+/)?.[0];
  assert.ok(imagePolicy, 'Desktop renderer must define its image policy');
  const temporaryUserData = mkdtempSync(join(tmpdir(), 'lingxi-composer-draft-electron-'));
  const vite = await createServer({
    root: fixtureRoot,
    cacheDir: join(temporaryUserData, 'vite'),
    configFile: false,
    logLevel: 'error',
    server: {
      host: '127.0.0.1', port: 0, strictPort: false, hmr: false,
      headers: { 'Content-Security-Policy': imagePolicy },
    },
    plugins: [react()],
    resolve: {
      alias: { '@renderer': resolve(electronRoot, 'src/renderer') },
      dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'],
    },
  });

  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port, 'Vite fixture server did not bind a port');
    const fixtureUrl = `http://127.0.0.1:${address.port}/composer-draft-fixture.html${scenario ? '?' + scenario : ''}`;
    const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0',
      LINGXI_TEST_USER_DATA: temporaryUserData, LINGXI_PROMPT_TEST_QUIT: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await runFixture(electronBinary, [...electronTestSwitches, composerDraftDriver, fixtureUrl], {
      cwd: electronRoot, env, scenario: scenario || 'composer-draft',
    });

    if (scenario === 'flow-now') {
      assert.deepEqual(result, { flowNow: true });
      return;
    }
    if (scenario === 'voice-quota') {
      assert.deepEqual(result, { quotaRecovery: true });
      return;
    }
    if (scenario === 'flow-retry') {
      assert.deepEqual(result, { flowRetry: true });
      return;
    }
    if (scenario === 'loading-caret') {
      assert.deepEqual(result, { loadingSelection: true });
      return;
    }
    if (scenario === 'space-drafts') {
      assert.deepEqual(result, { spaceDrafts: true });
      return;
    }

    if (process.env.LINGXI_TEST_PRELOAD) {
      assert.deepEqual(result, { nativeFileAttachments: true });
      return;
    }

    assert.deepEqual(result, {
      audioInteraction: {
        dictationStartRequests: ['listen'],
        dictatedText: 'dictated text',
        flowStartRequests: ['listen'],
      },
      modelSettings: {
        resetToDefaultVisible: false,
      },
      initialPicker: {
        sections: ['Paid', 'Free'],
        models: ['OpenRouter Auto', 'Anthropic: Claude Opus Latest', 'OpenRouter Free', 'InclusionAI: Ling 3.0 Flash Fin (free)'],
      },
      filteredPicker: {
        focused: 'Search models',
        models: ['InclusionAI: Ling 3.0 Flash Fin (free)'],
        clearVisible: true,
      },
      restoredA: 'draft for A',
      restoredB: 'draft for B',
      survivingDraft: 'draft that must survive',
      richDraft: {
        text: 'app.ts inspect this',
        mention: 'src/app.ts',
        image: 'tiny.png',
      },
      runningInteraction: {
        editable: true,
        addContextEnabled: true,
        goalEnabled: false,
        stopEnabled: false,
      },
      sentPending: 'pending follow-up',
    });
  } finally {
    await vite.close();
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
}

test('real Electron restores an independent unsent composer draft for each session', () => checkComposerDraft());
test('real Electron preserves the caret and directional selection when session loading completes', () => checkComposerDraft('loading-caret'));
test('Chat and Code retain rich drafts, adopt only confirmed sessions and insert handoff summaries without sending', () => checkComposerDraft('space-drafts'));
test('real Electron tags spoken and typed follow-ups only during the active voice conversation', () => checkComposerDraft('flow-now'));
test('real Electron retries silence and honors explicit Flow mode changes in both directions', () => checkComposerDraft('flow-retry'));

test('real Electron isolates realtime account failures and clears recovered voice trial warnings', () => checkComposerDraft('voice-quota'));
