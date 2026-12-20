import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SettingsStore } from '../src/main/settings';
import { audioDurationOptions, defaultAudioDurationSeconds } from '../src/shared/audioDuration';

test('voice input duration persists across restarts and rejects unsupported values', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'voice-duration-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const settings = new SettingsStore(folder);
  assert.equal(settings.getPublic().audioDurationSeconds ?? defaultAudioDurationSeconds, 600);
  for (const seconds of audioDurationOptions) {
    settings.update({ audioDurationSeconds: seconds });
    assert.equal(new SettingsStore(folder).getPublic().audioDurationSeconds, seconds);
  }
  for (const seconds of [-1, 0, 601, NaN]) {
    assert.throws(() => settings.update({ audioDurationSeconds: seconds }), /invalid audio duration/);
  }
  assert.equal(settings.getPublic().audioDurationSeconds, 600);
});
