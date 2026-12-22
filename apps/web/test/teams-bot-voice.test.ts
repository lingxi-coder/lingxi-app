import assert from 'node:assert/strict';
import test from 'node:test';
import vectors from '../../../packages/teams/contracts/bot-voice-vectors.json';
import { botVoiceDelivery } from '../../../packages/teams/bot-voice';

test('shared Bot voice presentation rules', () => {
  assert.ok(vectors.length);
  for (const vector of vectors) assert.equal(botVoiceDelivery(vector), vector.expected, JSON.stringify(vector));
});
