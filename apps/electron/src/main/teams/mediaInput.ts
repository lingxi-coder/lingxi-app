import type { TeamModelRoute } from './privateStore.js';

/** The codec and the selected model must both support the modality. */
export function teamModelAcceptsMedia(route: TeamModelRoute, mime: string): boolean {
  const models = route.model_profile.models;
  if (!Array.isArray(models)) return false;
  const model = models.find(row => row?.request_model === route.model_id);
  const input = model?.metadata?.inputModalities;
  if (!Array.isArray(input)) return false;
  if (mime === 'audio/wav') {
    if (!input.includes('audio')) return false;
    if (route.model_protocol === 'gemini_generate_content') return true;
    if (route.model_protocol !== 'open_ai_chat') return false;
    const { provider_id, auth } = route.model_profile;
    // Keep in sync with the pinned llm-client Chat audio dispatch policy.
    return provider_id === 'openrouter' || ((provider_id === 'openai' || provider_id === 'google')
      && !['chat_gpt_plan', 'chat_gpt_o_auth', 'copilot_bearer'].includes(String(auth)));
  }
  if (mime === 'video/mp4' && input.includes('video')) {
    return route.model_protocol === 'gemini_generate_content'
      || (route.model_protocol === 'open_ai_chat' && route.model_profile.provider_id === 'minimax'
        && ['minimax-m3', 'minimax-m3.1-flash-preview'].includes(route.model_id.toLowerCase()));
  }
  return false;
}

// The worker puts at most this many UTF-8 bytes from a text file in the model prompt.
const FILE_TEXT_BYTES = 256 * 1024;

export function geminiTeamTextFileBytes(bytes: Uint8Array): number {
  let end = Math.min(bytes.length, FILE_TEXT_BYTES);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, end).toString('utf8');
  return Buffer.byteLength(JSON.stringify(text));
}
