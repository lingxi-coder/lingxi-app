import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import electronBinary from 'electron';
import { build } from 'esbuild';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('Chat, unsent Code and edited handoff drafts survive restart, stay private and clear on send', async () => {
  await runRendererFixture('composer-restart', {
    executable: electronBinary, optimizeEntry: true, timeoutMs: 90_000,
    async runProcess(binary, args, options) {
      await build({
        entryPoints: [join(options.cwd, 'src/main/composerDraftStore.ts')],
        outfile: join(options.env.LINGXI_TEST_USER_DATA, 'draft-store.cjs'),
        platform: 'node', format: 'cjs', bundle: true,
      });
      // Start a fresh Electron main and renderer each time, sharing only the isolated profile.
      for (const phase of ['write', 'other-account', 'restore', 'after-send']) {
        const result = await runSettingsScreenProcess(binary, args, {
          ...options, scenario: `composer-restart/${phase}`, env: { ...options.env, LINGXI_RESTART_PHASE: phase },
        });
        assert.deepEqual(result.errors, [], phase);
        const text = { 'other-account': 'Private to the other account', restore: 'Reviewed and ready' }[phase];
        assert.deepEqual(result.sent, text ? [{ sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', text }] : [], phase);
      }
    },
  });
});
