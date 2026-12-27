import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLlmHandler } from '../src/llm-api.mjs';
import { createWebAudio, webAudioModels } from '../src/llm-audio.mjs';

const provider = { id: 'current', revision: 3, generationId: 'record-3', protocol: 'open_ai_responses',
  baseUrl: 'https://api.openai.com/v1', webUsable: true, models: [{ id: 'chat' }] };
const pin = { providerId: provider.id, revision: provider.revision, generationId: provider.generationId };
const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000', 'hex').toString('base64');

function fixture(record = provider, failure) {
  const calls = [];
  const vault = { list: async () => [record], take: async () => {}, openKey: async (uid, id) => {
    assert.equal(uid, 'alice'); assert.equal(id, 'current'); return { provider: record, apiKey: 'fixture' };
  } };
  const audio = createWebAudio({ vault, transport: async request => {
    calls.push(request);
    if (failure) return failure;
    const transcript = request.url.includes('open.bigmodel.cn') ? { choices: [{ message: { content: '你好' } }] } : { text: 'hello' };
    const bytes = request.url.endsWith('transcriptions') ? Buffer.from(JSON.stringify(transcript)) : Buffer.from('ID3x');
    return { status: 200, body: [bytes] };
  } });
  const handler = createLlmHandler({ vault, audio, verifyToken: async () => ({ uid: 'alice' }) });
  const send = body => handler(new Request('https://host/llmApi/' + (body ? 'audio' : 'providers'),
    { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer test' }, body: JSON.stringify(body) }));
  return { calls, send };
}

test('dictation and speech return only bounded public failure codes', async () => {
  for (const call of [{ kind: 'recognition', wav }, { kind: 'speech', text: 'hello' }]) {
    for (const [status, code, expected] of [
      [429, 'insufficient_quota', 'UPSTREAM_QUOTA'], [429, 'rate_limit_exceeded', 'UPSTREAM_RATE_LIMITED'],
      [401, 'invalid_api_key', 'UPSTREAM_AUTH'], [429, 'unknown', 'UPSTREAM_RATE_LIMITED'],
      [429, 'insufficient_quota'.padEnd(20000), 'UPSTREAM_RATE_LIMITED'],
    ]) {
      const bytes = Buffer.from(JSON.stringify({ error: { code, message: 'private' } }));
      const { send, calls } = fixture(provider, { status, body: [bytes.subarray(0, 12), bytes.subarray(12)] });
      const result = await (await send({ ...pin, ...call })).json();
      assert.equal(result.error.code, expected);
      assert.ok(!JSON.stringify(result).includes('private'));
      assert.equal(calls.length, 1);
    }
  }
});

test('web audio capabilities are per operation and use the server catalog', async () => {
  const custom = { ...provider, baseUrl: 'https://chat.example.org' };
  assert.deepEqual(webAudioModels(custom), {});
  assert.deepEqual(webAudioModels({ ...custom, models: [{ id: 'tts-1' }] }), { speech: 'tts-1' });
  const { send, calls } = fixture();
  const list = await (await send()).json();
  assert.deepEqual(list.providers[0].audio, { recognition: 'gpt-4o-mini-transcribe', speech: 'gpt-4o-mini-tts' });
  assert.equal(calls.length, 0);
});

test('Web proxy transcribes WAV and returns playable speech using the pinned vault record', async () => {
  const { send, calls } = fixture();
  assert.deepEqual(await (await send({ ...pin, kind: 'recognition', wav })).json(), { text: 'hello' });
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.match(calls[0].body.toString(), /gpt-4o-mini-transcribe/);
  assert.deepEqual(await (await send({ ...pin, kind: 'speech', text: 'sample' })).json(), { mp3: Buffer.from('ID3x').toString('base64') });
  assert.equal(JSON.parse(calls[1].body).model, 'gpt-4o-mini-tts');
  assert.equal(calls[1].headers.Authorization, 'Bearer fixture');
});

test('changed profiles, invalid WAV and user-supplied destinations fail before dispatch', async () => {
  const { send, calls } = fixture();
  for (const patch of [{ revision: 4 }, { generationId: 'removed' }, { wav: 'a'.repeat(80) }, { url: 'example' }]) {
    const response = await send({ ...pin, kind: 'recognition', wav, ...patch });
    assert.equal(response.ok, false);
  }
  assert.equal(calls.length, 0);
});

test('GLM audio follows the configured region and the appropriate transcript schema', async () => {
  const mainland = fixture({ ...provider, baseUrl: 'https://open.bigmodel.cn/api/paas/v4' });
  const international = fixture({ ...provider, baseUrl: 'https://api.z.ai/api/paas/v4' });
  for (const [service, text] of [[mainland, '你好'], [international, 'hello']]) {
    const result = await service.send({ ...pin, kind: 'recognition', wav });
    assert.deepEqual(await result.json(), { text });
    assert.match(service.calls[0].body.toString(), /glm-asr-2512/);
  }
  assert.ok((await mainland.send({ ...pin, kind: 'speech', text: '你好' })).ok);
  assert.equal(JSON.parse(mainland.calls[1].body).encode_format, 'mp3');
  assert.equal((await international.send({ ...pin, kind: 'speech', text: 'hi' })).ok, false);
  assert.equal(international.calls.length, 1);
});
