import assert from 'node:assert/strict';
import test from 'node:test';
import { testingLocales } from './support/teamsTestLocales';
import { teamsText } from '../../../packages/teams/i18n';
import { speechLabels } from '../../../packages/teams/speech-labels';
import vectors from '../../../packages/teams/contracts/bot-voice-vectors.json';
import { botVoiceDelivery } from '../../../packages/teams/bot-voice';

test('shared Bot voice presentation rules', () => {
  assert.ok(vectors.length);
  for (const vector of vectors) assert.equal(botVoiceDelivery(vector), vector.expected, JSON.stringify(vector));
});

test('live Bot calls keep provider quota distinct from throttling and authentication in every team locale', () => {
  for (const [locale, catalog] of Object.entries(testingLocales)) {
    const tr = speechLabels(teamsText(locale));
    assert.equal(tr('desktop_flow_cloud_quota_exhausted'), catalog.audio_guide_quota_title);
    assert.equal(tr('desktop_flow_cloud_rate_limited'), catalog.provider_account_rate_limited);
    assert.equal(tr('desktop_flow_cloud_needs_auth'), catalog.provider_account_auth_invalid);
  }
});
