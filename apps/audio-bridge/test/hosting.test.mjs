import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceHosting } from '../hosting.mjs';

test('Web conversations add only configured control and LiveKit origins to connect-src', () => {
  const base = JSON.parse(readFileSync(new URL('../../../firebase.json', import.meta.url), 'utf8'));
  const { config, policy } = voiceHosting(base, 'wss://room.example.org:9443/voice', 'wss://sfu.example.org');
  assert.ok(policy.includes("connect-src 'self' wss://room.example.org:9443 "));
  assert.equal(
    JSON.stringify(config).replace(' wss://room.example.org:9443 wss://sfu.example.org https://sfu.example.org', ''),
    JSON.stringify(base),
  );
  for (const bad of [
    'ws://room.example.org/voice',
    'wss://*/voice',
    'wss://a@b/voice',
    'wss://a;connect-src/voice',
    'wss://a/voice?key=x',
    'wss://a/voice#x',
  ]) {
    assert.throws(() => voiceHosting(base, bad, 'wss://sfu.example.org'));
    assert.throws(() => voiceHosting(base, 'wss://room.example.org:9443/voice', bad));
  }
});
