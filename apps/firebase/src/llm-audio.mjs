import { z } from 'zod';
import { providerId, VaultError } from './llm-vault.mjs';
import { statusCode } from './llm-upstream.mjs';
import { validTeamMedia } from './team-media-format.mjs';

// Only advertise adapters the Web proxy can actually execute. An OpenAI-compatible
// chat protocol alone does not imply that the host accepts recordings or speech.
export function webAudioModels(provider) {
  if (!provider.webUsable || !['open_ai_chat', 'open_ai_responses'].includes(provider.protocol)) return {};
  const base = provider.baseUrl.replace(/\/+$/u, '');
  if (base === 'https://api.z.ai/api/paas/v4') return { recognition: 'glm-asr-2512' };
  if (base === 'https://open.bigmodel.cn/api/paas/v4') return { recognition: 'glm-asr-2512', speech: 'glm-tts' };
  const models = provider.models.map(row => row.id);
  const official = base === 'https://api.openai.com/v1';
  const recognition = models.find(id => ['gpt-4o-mini-transcribe', 'gpt-4o-mini-transcribe-2025-12-15', 'gpt-4o-transcribe', 'whisper-1'].includes(id))
    ?? (official ? 'gpt-4o-mini-transcribe' : undefined);
  const speech = models.find(id => ['gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-12-15', 'tts-1', 'tts-1-hd'].includes(id))
    ?? (official ? 'gpt-4o-mini-tts' : undefined);
  return { ...(recognition && { recognition }), ...(speech && { speech }) };
}

const pin = { providerId, revision: z.number().int().positive(), generationId: z.string().min(1).max(128).nullable() };
const input = z.discriminatedUnion('kind', [
  z.object({ ...pin, kind: z.literal('recognition'), wav: z.string().min(64).max(2_560_060) }).strict(),
  z.object({ ...pin, kind: z.literal('speech'), text: z.string().trim().min(1).max(4096) }).strict(),
]);

async function audioErrorCode({ status, body }) {
  const fallback = statusCode(status);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      if (status !== 429 || (size += chunk.length) > 16_384) return fallback;
      chunks.push(chunk);
    }
    const error = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error;
    const code = error?.code || error?.type;
    if (['insufficient_quota', 'quota_exhausted', 'billing_hard_limit_reached', 'quota_exceeded'].includes(code))
      return 'UPSTREAM_QUOTA';
  } catch { /* Never relay provider text or a malformed body. */ }
  return fallback;
}

export function createWebAudio({ vault, transport }) {
  return async (uid, body, signal) => {
    const parsed = input.safeParse(body);
    if (!parsed.success) throw new VaultError(400, 'INVALID_INPUT');
    const call = parsed.data;
    await vault.take(uid, 'audio', { perMinute: 12, perDay: 300 });
    const { provider, apiKey } = await vault.openKey(uid, call.providerId);
    if (provider.revision !== call.revision || (provider.generationId ?? null) !== call.generationId)
      throw new VaultError(409, 'MODEL_PROVIDER_CHANGED');
    const model = webAudioModels(provider)[call.kind];
    if (!model) throw new VaultError(400, 'AUDIO_UNAVAILABLE');
    const base = provider.baseUrl.replace(/\/+$/u, '');
    const headers = { Authorization: `Bearer ${apiKey}` };
    let url, payload;
    if (call.kind === 'recognition') {
      const wav = Buffer.from(call.wav, 'base64');
      if (wav.toString('base64') !== call.wav || !validTeamMedia('audio/wav', wav)) throw new VaultError(400, 'INVALID_INPUT');
      if (model === 'glm-asr-2512' && wav.length > 30 * 32_000 + 44) throw new VaultError(413, 'AUDIO_TOO_LARGE');
      const form = new FormData();
      if (model === 'glm-asr-2512') form.append('stream', 'false');
      form.append('model', model);
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'recording.wav');
      const encoded = new Response(form);
      url = `${base}/audio/transcriptions`;
      headers['Content-Type'] = encoded.headers.get('Content-Type');
      payload = Buffer.from(await encoded.arrayBuffer());
    } else {
      url = `${base}/audio/speech`;
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(model === 'glm-tts' ? { model, input: call.text, encode_format: 'mp3', stream: false }
        : { model, voice: 'alloy', input: call.text, response_format: 'mp3' });
    }
    if (signal?.aborted) throw new VaultError(408, 'ABORTED');
    try {
      const response = await transport({ url, headers, body: payload, signal });
      if (response.status !== 200) {
        throw new VaultError(response.status === 429 ? 429 : 502, await audioErrorCode(response));
      }
      const chunks = [];
      const limit = call.kind === 'recognition' ? 128_000 : 6_000_000;
      let total = 0;
      for await (const chunk of response.body) {
        total += chunk.length;
        if (total > limit) throw new VaultError(502, 'AUDIO_TOO_LARGE');
        chunks.push(chunk);
      }
      const result = Buffer.concat(chunks);
      if (call.kind === 'recognition') {
        const json = JSON.parse(result.toString('utf8'));
        const transcript = model === 'glm-asr-2512' && base === 'https://open.bigmodel.cn/api/paas/v4'
          ? json.choices?.[0]?.message?.content : json.text;
        if (typeof transcript !== 'string' || !transcript.trim()) throw new VaultError(422, 'NO_SPEECH');
        return { text: transcript.trim() };
      }
      if (result.length < 4 || (result.toString('ascii', 0, 3) !== 'ID3' && !(result[0] === 0xff && (result[1] & 0xe0) === 0xe0)))
        throw new VaultError(502, 'INVALID_AUDIO');
      return { mp3: result.toString('base64') };
    } catch (error) {
      if (error instanceof VaultError) throw error;
      throw new VaultError(502, 'AUDIO_UNAVAILABLE');
    }
  };
}
