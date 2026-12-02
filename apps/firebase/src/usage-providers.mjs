// Matching the effective endpoint and wire protocol keeps reporting credentials
// scoped to the first-party service that handles the configured account.
const services = [
  [
    'openai',
    'OpenAI',
    'admin',
    'https://api.openai.com/v1',
    ['openai', 'openai-responses', 'open_ai_chat', 'open_ai_responses'],
  ],
  ['anthropic', 'Anthropic', 'admin', 'https://api.anthropic.com', ['anthropic', 'anthropic_messages']],
  [
    'gemini',
    'Google Gemini',
    'monitoring',
    'https://generativelanguage.googleapis.com/v1beta',
    ['gemini', 'gemini_generate_content'],
  ],
  [
    'openrouter',
    'OpenRouter',
    'management',
    'https://openrouter.ai/api/v1',
    ['openai', 'openai-responses', 'open_ai_chat', 'open_ai_responses'],
  ],
];
export function reportingProvider(baseUrl, protocol) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash)
    return null;
  if (protocol === 'vertex-gemini' && /^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/u.test(url.hostname))
    return { id: 'vertex-gemini', name: 'Google Vertex AI', reporting: 'monitoring' };
  const endpoint = url.origin + url.pathname.replace(/\/+$/u, '');
  const match = services.find(([, , , base, protocols]) => base === endpoint && protocols.includes(protocol));
  return match ? { id: match[0], name: match[1], reporting: match[2] } : null;
}
