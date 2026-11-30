import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { teamModelAcceptsMedia, workerAcceptsTeamMedia } from '../src/main/teams/mediaInput.js';
import type { TeamModelRoute } from '../src/main/teams/privateStore.js';

const route = (model_protocol: string, modalities: string[], provider_id = 'generic', model_id = 'selected'): TeamModelRoute => ({
  model_provider: 'profile', credential_id: 'test', model_endpoint: 'https://example.invalid', model_id, model_protocol,
  model_profile: { provider_id, models: [
    { request_model: 'other', metadata: { inputModalities: ['audio', 'video'] } },
    { request_model: model_id, metadata: { inputModalities: modalities } },
  ] },
});

test('Team Bot media requires both the selected model modality and an eligible codec', () => {
  assert.equal(teamModelAcceptsMedia(route('gemini_generate_content', ['video']), 'video/mp4'), true);
  assert.equal(teamModelAcceptsMedia(route('gemini_generate_content', ['video']), 'audio/wav'), false);
  assert.equal(teamModelAcceptsMedia(route('gemini_generate_content', ['audio']), 'audio/wav'), true);
  assert.equal(teamModelAcceptsMedia(route('open_ai_chat', ['audio', 'video']), 'audio/wav'), true);
  assert.equal(teamModelAcceptsMedia(route('open_ai_chat', ['audio', 'video']), 'video/mp4'), false);
  assert.equal(teamModelAcceptsMedia(route('open_ai_chat', ['video'], 'minimax', 'MiniMax-M3'), 'video/mp4'), true);
  assert.equal(teamModelAcceptsMedia(route('anthropic_messages', ['audio', 'video']), 'audio/wav'), false);
  assert.equal(teamModelAcceptsMedia(route('open_ai_responses', ['audio', 'video']), 'video/mp4'), false);
});

test('Team Bot retries an unavailable Worker and allows time for a cold launch', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'team-media-worker-'));
  const worker = join(directory, 'worker');
  try {
    assert.equal(await workerAcceptsTeamMedia(worker), false);
    await writeFile(worker, '#!/bin/sh\nsleep 2\nprintf "%s\\n" team-media-attachments-v1\n', { mode: 0o700 });
    assert.equal(await workerAcceptsTeamMedia(worker), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
